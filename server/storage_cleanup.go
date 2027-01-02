package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	oldBackendCopyPending     = "pending"
	oldBackendCopyFailed      = "failed"
	oldBackendCopyCleaned     = "cleaned"
	oldBackendCopyInvalidated = "invalidated"
)

type blobBackendCopy struct {
	ID              int64  `json:"id"`
	BlobID          string `json:"blobId"`
	UserID          int64  `json:"userId"`
	Kind            string `json:"kind"`
	SHA256          string `json:"sha256"`
	Size            int64  `json:"size"`
	SourceBackendID string `json:"sourceBackendId"`
	SourceKey       string `json:"sourceKey"`
	TargetBackendID string `json:"targetBackendId"`
	TargetKey       string `json:"targetKey"`
	MigrationJobID  string `json:"migrationJobId"`
	MigratedAt      int64  `json:"migratedAt"`
	CleanupAfter    int64  `json:"cleanupAfter"`
	State           string `json:"state"`
	LastError       string `json:"lastError,omitempty"`
	CleanedAt       int64  `json:"cleanedAt,omitempty"`
}

type oldBackendReport struct {
	BackendID        string `json:"backendId"`
	Name             string `json:"name"`
	Kind             string `json:"kind"`
	PendingCount     int64  `json:"pendingCount"`
	PendingBytes     int64  `json:"pendingBytes"`
	FailedCount      int64  `json:"failedCount"`
	FailedBytes      int64  `json:"failedBytes"`
	EligibleCount    int64  `json:"eligibleCount"`
	EligibleBytes    int64  `json:"eligibleBytes"`
	InvalidatedCount int64  `json:"invalidatedCount"`
	OldestMigratedAt int64  `json:"oldestMigratedAt"`
	NextEligibleAt   int64  `json:"nextEligibleAt"`
}

func (s *Server) oldBackendGraceDays() int {
	raw := strings.TrimSpace(s.store.getSetting("old_backend_grace_days", "7"))
	if raw == "" {
		return 7
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return 7
	}
	if n > 3650 {
		n = 3650
	}
	return n
}

func (s *Server) oldBackendGrace() time.Duration {
	return time.Duration(s.oldBackendGraceDays()) * 24 * time.Hour
}

func (s *Store) recordBackendCopy(c blobBackendCopy) error {
	_, err := s.db.Exec(`INSERT INTO blob_backend_copies(blob_id,user_id,kind,sha256,size,source_backend_id,source_key,target_backend_id,target_key,migration_job_id,migrated_at,cleanup_after,state)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		c.BlobID, c.UserID, c.Kind, c.SHA256, c.Size, c.SourceBackendID, c.SourceKey, c.TargetBackendID, c.TargetKey, c.MigrationJobID, c.MigratedAt, c.CleanupAfter, oldBackendCopyPending)
	return err
}

func (s *Store) invalidateBackendCopiesForActive(activeID string) error {
	if activeID == "" {
		return nil
	}
	_, err := s.db.Exec(`UPDATE blob_backend_copies SET state=?,last_error=? WHERE source_backend_id=? AND state IN (?,?)`,
		oldBackendCopyInvalidated, "源后端重新成为当前后端", activeID, oldBackendCopyPending, oldBackendCopyFailed)
	return err
}

func scanBackendCopy(scan func(...any) error) (blobBackendCopy, error) {
	var c blobBackendCopy
	err := scan(&c.ID, &c.BlobID, &c.UserID, &c.Kind, &c.SHA256, &c.Size, &c.SourceBackendID, &c.SourceKey, &c.TargetBackendID, &c.TargetKey, &c.MigrationJobID, &c.MigratedAt, &c.CleanupAfter, &c.State, &c.LastError, &c.CleanedAt)
	return c, err
}

const backendCopyColumns = `id,blob_id,user_id,kind,sha256,size,source_backend_id,source_key,target_backend_id,target_key,migration_job_id,migrated_at,cleanup_after,state,last_error,cleaned_at`

func (s *Store) backendCopyRows() ([]blobBackendCopy, error) {
	rows, err := s.db.Query(`SELECT ` + backendCopyColumns + ` FROM blob_backend_copies ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []blobBackendCopy{}
	for rows.Next() {
		c, err := scanBackendCopy(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Server) oldBackendCopiesReport(now time.Time) ([]oldBackendReport, error) {
	rows, err := s.store.backendCopyRows()
	if err != nil {
		return nil, err
	}
	backendRows, err := s.store.storageBackendRows()
	if err != nil {
		return nil, err
	}
	names := map[string]storageBackendRow{}
	for _, row := range backendRows {
		names[row.ID] = row
	}
	activeID := s.activeBackendID
	byID := map[string]*oldBackendReport{}
	for _, copy := range rows {
		if copy.State == oldBackendCopyCleaned {
			continue
		}
		report := byID[copy.SourceBackendID]
		if report == nil {
			row := names[copy.SourceBackendID]
			report = &oldBackendReport{BackendID: copy.SourceBackendID, Name: row.Name, Kind: row.Kind}
			byID[copy.SourceBackendID] = report
		}
		switch copy.State {
		case oldBackendCopyFailed:
			report.FailedCount++
			report.FailedBytes += copy.Size
			if copy.SourceBackendID != activeID && copy.CleanupAfter <= now.UnixMilli() {
				report.EligibleCount++
				report.EligibleBytes += copy.Size
			}
		case oldBackendCopyInvalidated:
			report.InvalidatedCount++
		case oldBackendCopyPending:
			report.PendingCount++
			report.PendingBytes += copy.Size
			if copy.SourceBackendID != activeID && copy.CleanupAfter <= now.UnixMilli() {
				report.EligibleCount++
				report.EligibleBytes += copy.Size
			}
			if report.OldestMigratedAt == 0 || copy.MigratedAt < report.OldestMigratedAt {
				report.OldestMigratedAt = copy.MigratedAt
			}
			if report.NextEligibleAt == 0 || copy.CleanupAfter < report.NextEligibleAt {
				report.NextEligibleAt = copy.CleanupAfter
			}
		}
	}
	out := []oldBackendReport{}
	for _, report := range byID {
		out = append(out, *report)
	}
	// Stable ordering for the admin UI.
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].BackendID < out[i].BackendID {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out, nil
}

func (s *Store) updateBackendCopyState(id int64, state, lastError string, cleanedAt int64) error {
	_, err := s.db.Exec(`UPDATE blob_backend_copies SET state=?,last_error=?,cleaned_at=? WHERE id=?`, state, lastError, cleanedAt, id)
	return err
}

// sameBackendStorage detects two backend IDs that point at the same physical
// location. Cleanup must never delete a key that is also the current object.
func (s *Server) sameBackendStorage(a, b string) bool {
	if a == b {
		return true
	}
	ra, errA := s.store.storageBackendRow(a)
	rb, errB := s.store.storageBackendRow(b)
	if errA != nil || errB != nil || ra == nil || rb == nil || ra.Kind != rb.Kind {
		return false
	}
	ca, errA := decryptStorageConfig(s.configKey, ra.ConfigEnc)
	cb, errB := decryptStorageConfig(s.configKey, rb.ConfigEnc)
	if errA != nil || errB != nil {
		return false
	}
	switch ra.Kind {
	case "local":
		return strings.TrimSpace(effectiveLocalDir(ca, s.files.Root())) == strings.TrimSpace(effectiveLocalDir(cb, s.files.Root()))
	case "s3":
		return strings.TrimSpace(ca.S3Endpoint) == strings.TrimSpace(cb.S3Endpoint) && strings.TrimSpace(ca.S3Bucket) == strings.TrimSpace(cb.S3Bucket)
	case "webdav":
		return strings.TrimSpace(ca.WebDAVURL) == strings.TrimSpace(cb.WebDAVURL) && strings.TrimSpace(ca.WebDAVPrefix) == strings.TrimSpace(cb.WebDAVPrefix)
	default:
		return false
	}
}

func (s *Server) verifyBackendObject(ctx context.Context, backendID, key string, size int64, sha string) error {
	backend, err := s.blobBackendFor(backendID)
	if err != nil {
		return err
	}
	rc, err := backend.Open(ctx, key)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	n, err := io.Copy(h, rc)
	if err != nil {
		return err
	}
	if n != size || !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), sha) {
		return errors.New("当前副本校验失败")
	}
	return nil
}

func (s *Server) startCleanupOldBackendJob(sourceID string) (*StorageJob, error) {
	if s.restoreActive.Load() {
		return nil, errors.New("数据恢复进行中")
	}
	if s.storageWritesBlocked() {
		return nil, errors.New("已有存储任务进行中")
	}
	activeJobs, err := s.store.activeStorageJobs()
	if err != nil {
		return nil, err
	}
	if len(activeJobs) > 0 {
		return nil, errors.New("已有存储任务进行中")
	}
	sourceID = strings.TrimSpace(sourceID)
	if sourceID == s.activeBackendID {
		return nil, errors.New("当前活动后端不能清理")
	}
	if sourceID != "" {
		row, err := s.store.storageBackendRow(sourceID)
		if err != nil || row == nil {
			return nil, errors.New("源后端不存在")
		}
	}
	where := `state IN (?,?) AND cleanup_after<=? AND source_backend_id<>?`
	args := []any{oldBackendCopyPending, oldBackendCopyFailed, time.Now().UnixMilli(), s.activeBackendID}
	if sourceID != "" {
		where += ` AND source_backend_id=?`
		args = append(args, sourceID)
	}
	var count, bytes int64
	if err := s.store.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM blob_backend_copies WHERE `+where, args...).Scan(&count, &bytes); err != nil {
		return nil, err
	}
	if count == 0 {
		return nil, errors.New("没有到期且可清理的旧后端副本")
	}
	now := time.Now().UnixMilli()
	job := StorageJob{ID: "job_" + randomHex(10), Kind: "cleanup_old_backend", State: "running", SourceID: sourceID, Total: count, BytesTotal: bytes, CreatedAt: now, UpdatedAt: now}
	if err := s.store.insertStorageJob(job); err != nil {
		return nil, err
	}
	s.beginStorageActivity(job.Kind, job.ID)
	s.startStorageJobWorker(job.ID)
	s.store.audit(nil, "admin", "old_backend_cleanup_start", job.ID)
	return &job, nil
}

func (s *Server) runCleanupOldBackendJob(job *StorageJob) {
	now := time.Now().UnixMilli()
	where := `state IN (?,?) AND cleanup_after<=? AND source_backend_id<>?`
	args := []any{oldBackendCopyPending, oldBackendCopyFailed, now, s.activeBackendID}
	if job.SourceID != "" {
		where += ` AND source_backend_id=?`
		args = append(args, job.SourceID)
	}
	rows, err := s.store.db.Query(`SELECT `+backendCopyColumns+` FROM blob_backend_copies WHERE `+where+` ORDER BY id`, args...)
	if err != nil {
		s.failStorageJob(job, "读取旧后端副本失败")
		return
	}
	copies := []blobBackendCopy{}
	for rows.Next() {
		copy, err := scanBackendCopy(rows.Scan)
		if err != nil {
			rows.Close()
			s.failStorageJob(job, "读取旧后端副本失败")
			return
		}
		copies = append(copies, copy)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		s.failStorageJob(job, "读取旧后端副本失败")
		return
	}
	ctx := context.Background()
	lastError := ""
	for _, copy := range copies {
		currentJob, err := s.store.storageJob(job.ID)
		if err != nil || currentJob == nil {
			return
		}
		if currentJob.State == "paused" {
			return
		}
		if currentJob.State != "running" {
			s.clearStorageActivity(job.ID)
			return
		}
		job = currentJob
		if copy.SourceBackendID == s.activeBackendID {
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyInvalidated, "源后端当前正在使用", 0)
			continue
		}
		var currentBackend, currentKind, currentSHA string
		var currentUser, currentSize int64
		queryErr := s.store.data.QueryRow(`SELECT backend_id,user_id,kind,sha256,size FROM blobs WHERE id=?`, copy.BlobID).
			Scan(&currentBackend, &currentUser, &currentKind, &currentSHA, &currentSize)
		if errors.Is(queryErr, sql.ErrNoRows) {
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyInvalidated, "当前 blob 已不存在", 0)
			continue
		}
		if queryErr != nil {
			job.Failed++
			lastError = "查询当前 blob 失败"
			job.Error = lastError
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyFailed, lastError, 0)
			_ = s.store.updateStorageJob(*job)
			continue
		}
		if currentBackend == "" {
			currentBackend = s.activeBackendID
		}
		if currentBackend == copy.SourceBackendID {
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyInvalidated, "当前 blob 仍在源后端", 0)
			continue
		}
		if s.sameBackendStorage(copy.SourceBackendID, currentBackend) {
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyInvalidated, "源后端与当前后端指向同一存储位置", 0)
			continue
		}
		var refs int
		_ = s.store.data.QueryRow(`SELECT COUNT(*) FROM blobs WHERE backend_id=? AND user_id=? AND kind=? AND sha256=?`,
			copy.SourceBackendID, copy.UserID, copy.Kind, copy.SHA256).Scan(&refs)
		if refs > 0 {
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyInvalidated, "仍有 blob 引用源后端对象", 0)
			continue
		}
		currentKey, keyErr := s.storageBlobKeyFor(currentBackend, currentUser, currentKind, currentSHA)
		if keyErr != nil {
			job.Failed++
			lastError = "解析当前存储键失败"
			job.Error = lastError
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyFailed, lastError, 0)
			_ = s.store.updateStorageJob(*job)
			continue
		}
		if verifyErr := s.verifyBackendObject(ctx, currentBackend, currentKey, currentSize, currentSHA); verifyErr != nil {
			job.Failed++
			lastError = "当前副本不可用: " + verifyErr.Error()
			job.Error = lastError
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyFailed, lastError, 0)
			_ = s.store.updateStorageJob(*job)
			continue
		}
		sourceBackend, backendErr := s.blobBackendFor(copy.SourceBackendID)
		if backendErr != nil {
			job.Failed++
			lastError = "读取源后端失败: " + backendErr.Error()
			job.Error = lastError
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyFailed, lastError, 0)
			_ = s.store.updateStorageJob(*job)
			continue
		}
		if deleteErr := sourceBackend.Delete(ctx, copy.SourceKey); deleteErr != nil {
			job.Failed++
			lastError = "删除旧副本失败: " + deleteErr.Error()
			job.Error = lastError
			_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyFailed, lastError, 0)
			_ = s.store.updateStorageJob(*job)
			continue
		}
		_ = s.store.updateBackendCopyState(copy.ID, oldBackendCopyCleaned, "", time.Now().UnixMilli())
		job.Done++
		job.BytesDone += copy.Size
		job.Error = lastError
		if err := s.store.updateStorageJob(*job); err != nil {
			s.failStorageJob(job, "保存清理进度失败")
			return
		}
	}
	job.FinishedAt = time.Now().UnixMilli()
	if job.Failed > 0 {
		job.State = "failed"
		job.Error = lastError
	} else {
		job.State = "done"
		job.Error = ""
	}
	_ = s.store.updateStorageJob(*job)
	s.clearStorageActivity(job.ID)
	if job.State == "done" {
		s.store.audit(nil, "admin", "old_backend_cleanup_done", fmt.Sprintf("%d bytes", job.BytesDone))
	}
}

func (s *Server) handleOldBackendCopies(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	now := time.Now()
	backends, err := s.oldBackendCopiesReport(now)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取旧后端副本报告失败")
		return
	}
	rows, _ := s.store.backendCopyRows()
	preview := []blobBackendCopy{}
	for _, copy := range rows {
		if len(preview) >= 200 {
			break
		}
		if copy.State != oldBackendCopyCleaned {
			preview = append(preview, copy)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"now": now.UnixMilli(), "graceDays": s.oldBackendGraceDays(),
		"backends": backends, "preview": preview,
	})
}

func (s *Server) handleOldBackendCleanup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	var req struct {
		SourceBackendID string `json:"sourceBackendId"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "清理参数无效")
		return
	}
	job, err := s.startCleanupOldBackendJob(req.SourceBackendID)
	if err != nil {
		writeErr(w, http.StatusConflict, "storage_job", err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
}
