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
	"strings"
	"sync"
	"time"
)

type StorageJob struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	State      string `json:"state"`
	SourceID   string `json:"sourceId,omitempty"`
	TargetID   string `json:"targetId,omitempty"`
	Payload    string `json:"payload,omitempty"`
	Total      int64  `json:"total"`
	Done       int64  `json:"done"`
	Failed     int64  `json:"failed"`
	BytesTotal int64  `json:"bytesTotal"`
	BytesDone  int64  `json:"bytesDone"`
	Cursor     string `json:"cursor,omitempty"`
	Error      string `json:"error,omitempty"`
	CreatedAt  int64  `json:"createdAt"`
	UpdatedAt  int64  `json:"updatedAt"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

type storageJobWorkerState struct {
	mu      sync.Mutex
	workers map[string]bool
}

func (s *Store) storageJobRows(limit int) ([]StorageJob, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.db.Query(`SELECT id,kind,state,source_id,target_id,payload,total,done,failed,bytes_total,bytes_done,cursor,error,created_at,updated_at,finished_at FROM storage_jobs ORDER BY created_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageJob{}
	for rows.Next() {
		var j StorageJob
		if err := rows.Scan(&j.ID, &j.Kind, &j.State, &j.SourceID, &j.TargetID, &j.Payload, &j.Total, &j.Done, &j.Failed, &j.BytesTotal, &j.BytesDone, &j.Cursor, &j.Error, &j.CreatedAt, &j.UpdatedAt, &j.FinishedAt); err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Store) storageJob(id string) (*StorageJob, error) {
	var j StorageJob
	err := s.db.QueryRow(`SELECT id,kind,state,source_id,target_id,payload,total,done,failed,bytes_total,bytes_done,cursor,error,created_at,updated_at,finished_at FROM storage_jobs WHERE id=?`, id).
		Scan(&j.ID, &j.Kind, &j.State, &j.SourceID, &j.TargetID, &j.Payload, &j.Total, &j.Done, &j.Failed, &j.BytesTotal, &j.BytesDone, &j.Cursor, &j.Error, &j.CreatedAt, &j.UpdatedAt, &j.FinishedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &j, nil
}

func (s *Store) insertStorageJob(j StorageJob) error {
	_, err := s.db.Exec(`INSERT INTO storage_jobs(id,kind,state,source_id,target_id,payload,total,done,failed,bytes_total,bytes_done,cursor,error,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		j.ID, j.Kind, j.State, j.SourceID, j.TargetID, j.Payload, j.Total, j.Done, j.Failed, j.BytesTotal, j.BytesDone, j.Cursor, j.Error, j.CreatedAt, j.UpdatedAt, j.FinishedAt)
	return err
}

func (s *Store) updateStorageJob(j StorageJob) error {
	j.UpdatedAt = time.Now().UnixMilli()
	_, err := s.db.Exec(`UPDATE storage_jobs SET state=?,source_id=?,target_id=?,payload=?,total=?,done=?,failed=?,bytes_total=?,bytes_done=?,cursor=?,error=?,updated_at=?,finished_at=? WHERE id=?`,
		j.State, j.SourceID, j.TargetID, j.Payload, j.Total, j.Done, j.Failed, j.BytesTotal, j.BytesDone, j.Cursor, j.Error, j.UpdatedAt, j.FinishedAt, j.ID)
	return err
}

func (s *Store) activeStorageJobs() ([]StorageJob, error) {
	rows, err := s.db.Query(`SELECT id,kind,state,source_id,target_id,payload,total,done,failed,bytes_total,bytes_done,cursor,error,created_at,updated_at,finished_at FROM storage_jobs WHERE state IN ('running','paused') ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageJob{}
	for rows.Next() {
		var j StorageJob
		if err := rows.Scan(&j.ID, &j.Kind, &j.State, &j.SourceID, &j.TargetID, &j.Payload, &j.Total, &j.Done, &j.Failed, &j.BytesTotal, &j.BytesDone, &j.Cursor, &j.Error, &j.CreatedAt, &j.UpdatedAt, &j.FinishedAt); err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Server) beginStorageActivity(kind, id string) {
	s.storageActivityMu.Lock()
	s.storageActivity = &storageActivity{Kind: kind, ID: id}
	s.storageActivityMu.Unlock()
}

func (s *Server) clearStorageActivity(id string) {
	s.storageActivityMu.Lock()
	if s.storageActivity != nil && (id == "" || s.storageActivity.ID == id) {
		s.storageActivity = nil
	}
	s.storageActivityMu.Unlock()
}

func (s *Server) storageWritesBlocked() bool {
	s.storageActivityMu.RLock()
	defer s.storageActivityMu.RUnlock()
	return s.storageActivity != nil
}

func (s *Server) storageSyncBlocked() bool {
	s.storageActivityMu.RLock()
	defer s.storageActivityMu.RUnlock()
	if s.storageActivity == nil {
		return false
	}
	return s.storageActivity.Kind == "backup_instance" || s.storageActivity.Kind == "restore" || s.storageActivity.Kind == "move_users_root"
}

type storageActivity struct {
	Kind string
	ID   string
}

func (s *Server) storageJobWorkerActive(id string) bool {
	s.storageJobWorkerState.mu.Lock()
	defer s.storageJobWorkerState.mu.Unlock()
	return s.storageJobWorkerState.workers[id]
}

func (s *Server) startStorageJobWorker(id string) {
	s.storageJobWorkerState.mu.Lock()
	if s.storageJobWorkerState.workers == nil {
		s.storageJobWorkerState.workers = map[string]bool{}
	}
	if s.storageJobWorkerState.workers[id] {
		s.storageJobWorkerState.mu.Unlock()
		return
	}
	s.storageJobWorkerState.workers[id] = true
	s.storageJobWorkerState.mu.Unlock()
	go func() {
		defer func() {
			s.storageJobWorkerState.mu.Lock()
			delete(s.storageJobWorkerState.workers, id)
			s.storageJobWorkerState.mu.Unlock()
		}()
		s.runStorageJob(id)
	}()
}

func (s *Server) resumeStorageJobs() error {
	jobs, err := s.store.activeStorageJobs()
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if job.Kind == "backup_instance" {
			job.State = "failed"
			job.Error = "服务重启，请重新创建备份"
			job.FinishedAt = time.Now().UnixMilli()
			_ = s.store.updateStorageJob(job)
			continue
		}
		s.beginStorageActivity(job.Kind, job.ID)
		if job.State == "running" {
			s.startStorageJobWorker(job.ID)
		}
	}
	return nil
}

func (s *Server) runStorageJob(id string) {
	for {
		job, err := s.store.storageJob(id)
		if err != nil || job == nil {
			s.clearStorageActivity(id)
			return
		}
		if job.State == "paused" {
			time.Sleep(350 * time.Millisecond)
			continue
		}
		if job.State != "running" {
			s.clearStorageActivity(id)
			return
		}
		switch job.Kind {
		case "migrate_backend":
			s.runMigrationJob(job)
		case "backup_instance":
			s.runBackupJob(job)
			return
		case "cleanup_old_backend":
			s.runCleanupOldBackendJob(job)
			return
		case "move_users_root":
			s.runMoveRootJob(job)
		default:
			job.State = "failed"
			job.Error = "unsupported storage job"
			job.FinishedAt = time.Now().UnixMilli()
			_ = s.store.updateStorageJob(*job)
			s.clearStorageActivity(id)
			return
		}
	}
}

func (s *Server) runMigrationJob(job *StorageJob) {
	target, err := s.store.storageBackendRow(job.TargetID)
	if err != nil || target == nil {
		s.failStorageJob(job, "目标存储后端不存在")
		return
	}
	for {
		current, err := s.store.storageJob(job.ID)
		if err != nil || current == nil {
			return
		}
		if current.State == "paused" {
			return
		}
		if current.State != "running" {
			s.clearStorageActivity(job.ID)
			return
		}
		var id string
		var uid int64
		var sha, name, kind, backendID string
		var size int64
		queryErr := s.store.data.QueryRow(`SELECT id,user_id,sha256,size,name,kind,backend_id FROM blobs WHERE backend_id<>? AND id>? ORDER BY id LIMIT 1`, job.TargetID, current.Cursor).
			Scan(&id, &uid, &sha, &size, &name, &kind, &backendID)
		if errors.Is(queryErr, sql.ErrNoRows) {
			s.finishMigrationJob(current, target)
			return
		}
		if queryErr != nil {
			s.failStorageJob(current, "查询待迁移文件失败")
			return
		}
		if backendID == "" {
			backendID = job.SourceID
			if _, err := s.store.data.Exec(`UPDATE blobs SET backend_id=? WHERE id=?`, backendID, id); err != nil {
				s.failStorageJob(current, "补齐后端引用失败")
				return
			}
		}
		srcKey, err := s.storageBlobKeyFor(backendID, uid, kind, sha)
		dstKey, dstKeyErr := s.storageBlobKeyFor(job.TargetID, uid, kind, sha)
		var copyErr error
		if err != nil {
			copyErr = err
		} else if dstKeyErr != nil {
			copyErr = dstKeyErr
		} else if srcKey == dstKey && backendID == job.TargetID {
			copyErr = nil
		} else {
			copyErr = s.copyBlob(context.Background(), backendID, srcKey, job.TargetID, dstKey, size, contentTypeFor(kind, name), sha)
		}
		current.Cursor = id
		if copyErr != nil {
			current.Failed++
			current.Error = fmt.Sprintf("%s: %v", id, copyErr)
			_ = s.store.updateStorageJob(*current)
			s.failStorageJob(current, current.Error)
			return
		}
		migratedAt := time.Now().UnixMilli()
		if err := s.store.recordBackendCopy(blobBackendCopy{BlobID: id, UserID: uid, Kind: kind, SHA256: sha, Size: size, SourceBackendID: backendID, SourceKey: srcKey, TargetBackendID: job.TargetID, TargetKey: dstKey, MigrationJobID: job.ID, MigratedAt: migratedAt, CleanupAfter: migratedAt + s.oldBackendGrace().Milliseconds()}); err != nil {
			s.failStorageJob(current, "记录旧后端副本账本失败")
			return
		}
		if _, err := s.store.data.Exec(`UPDATE blobs SET backend_id=? WHERE id=?`, job.TargetID, id); err != nil {
			s.failStorageJob(current, "更新文件后端引用失败")
			return
		}
		current.Done++
		current.BytesDone += size
		if current.Total > 0 && current.Done > current.Total {
			current.Total = current.Done
		}
		lock := s.userContentLock(uid)
		lock.Lock()
		persistErr := s.persistUserBlobs(uid, []string{kind})
		lock.Unlock()
		if persistErr != nil {
			s.failStorageJob(current, "保存用户数据失败")
			return
		}
		if err := s.store.updateStorageJob(*current); err != nil {
			s.failStorageJob(current, "保存任务进度失败")
			return
		}
		job = current
	}
}

func (s *Server) copyBlob(ctx context.Context, sourceID, srcKey, targetID, dstKey string, size int64, contentType, expectedSHA string) error {
	src, err := s.blobBackendFor(sourceID)
	if err != nil {
		return err
	}
	dst, err := s.blobBackendFor(targetID)
	if err != nil {
		return err
	}
	rc, err := src.Open(ctx, srcKey)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	if err := dst.Put(ctx, dstKey, io.TeeReader(rc, h), size, contentType); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != expectedSHA {
		return errors.New("源文件 SHA-256 不一致")
	}
	check, err := dst.Open(ctx, dstKey)
	if err != nil {
		return err
	}
	defer check.Close()
	h2 := sha256.New()
	n, err := io.Copy(h2, check)
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(h2.Sum(nil)) != expectedSHA {
		return errors.New("目标文件校验失败")
	}
	return nil
}

func (s *Server) failStorageJob(job *StorageJob, message string) {
	if job == nil {
		return
	}
	job.State = "failed"
	job.Error = message
	job.FinishedAt = time.Now().UnixMilli()
	_ = s.store.updateStorageJob(*job)
	s.clearStorageActivity(job.ID)
}

func (s *Server) finishMigrationJob(job *StorageJob, target *storageBackendRow) {
	if job.Failed > 0 {
		s.failStorageJob(job, job.Error)
		return
	}
	cfg, err := decryptStorageConfig(s.configKey, target.ConfigEnc)
	if err != nil {
		s.failStorageJob(job, "读取目标存储配置失败")
		return
	}
	be, err := newBlobBackendFor(target.Kind, s.files.Root(), cfg)
	if err != nil {
		s.failStorageJob(job, "初始化目标存储失败")
		return
	}
	if err := s.store.setSetting("active_storage_backend", target.ID); err != nil {
		s.failStorageJob(job, "保存活动存储后端失败")
		return
	}
	s.blobs = be
	s.activeBackendID = target.ID
	_ = s.store.invalidateBackendCopiesForActive(target.ID)
	if s.blobPool == nil {
		s.blobPool = map[string]BlobBackend{}
	}
	s.blobPool[target.ID] = be
	s.cfg.StorageBackend = target.Kind
	if target.Kind == "local" {
		s.cfg.StorageLocalDir = effectiveLocalDir(cfg, s.files.Root())
	}
	job.State = "done"
	job.FinishedAt = time.Now().UnixMilli()
	job.Error = ""
	_ = s.store.updateStorageJob(*job)
	s.clearStorageActivity(job.ID)
	s.store.audit(nil, "system", "storage_migrated", target.ID)
}

func (s *Server) handleStorageJobs(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		jobs, err := s.store.storageJobRows(30)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "读取任务失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs, "busy": s.storageWritesBlocked()})
	case http.MethodPost:
		var req struct {
			Kind     string `json:"kind"`
			TargetID string `json:"targetId"`
		}
		if err := decodeJSON(r, &req); err != nil || req.Kind != "migrate_backend" {
			writeErr(w, http.StatusBadRequest, "bad_request", "不支持的任务")
			return
		}
		job, err := s.startMigrationJob(req.TargetID)
		if err != nil {
			code := http.StatusConflict
			if strings.Contains(err.Error(), "storage test failed") {
				code = http.StatusBadGateway
			}
			writeErr(w, code, "storage_job", err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) startMigrationJob(targetID string) (*StorageJob, error) {
	if strings.TrimSpace(targetID) == "" {
		return nil, errors.New("请选择目标存储后端")
	}
	if targetID == s.activeBackendID {
		return nil, errors.New("目标与当前存储相同")
	}
	activeJobs, err := s.store.activeStorageJobs()
	if err != nil {
		return nil, err
	}
	if len(activeJobs) > 0 {
		return nil, errors.New("已有存储任务进行中")
	}
	target, err := s.store.storageBackendRow(targetID)
	if err != nil || target == nil {
		return nil, errors.New("目标存储后端不存在")
	}
	cfg, err := decryptStorageConfig(s.configKey, target.ConfigEnc)
	if err != nil {
		return nil, err
	}
	if err := s.testStorageBackend(target.Kind, cfg); err != nil {
		return nil, fmt.Errorf("storage test failed: %w", err)
	}
	var total int64
	var bytes int64
	_ = s.store.data.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM blobs WHERE backend_id<>?`, targetID).Scan(&total, &bytes)
	now := time.Now().UnixMilli()
	job := StorageJob{
		ID: "job_" + randomHex(10), Kind: "migrate_backend", State: "running",
		SourceID: s.activeBackendID, TargetID: targetID, Total: total, BytesTotal: bytes,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := s.store.insertStorageJob(job); err != nil {
		return nil, err
	}
	s.beginStorageActivity(job.Kind, job.ID)
	s.startStorageJobWorker(job.ID)
	s.store.audit(nil, "admin", "storage_migration_start", targetID)
	return &job, nil
}

func (s *Server) handleStorageJobByID(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/admin/storage/jobs/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeErr(w, http.StatusNotFound, "not_found", "任务不存在")
		return
	}
	id := parts[0]
	job, err := s.store.storageJob(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取任务失败")
		return
	}
	if job == nil {
		writeErr(w, http.StatusNotFound, "not_found", "任务不存在")
		return
	}
	if len(parts) == 1 {
		if r.Method != http.MethodGet {
			methodNotAllowed(w)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"job": job})
		return
	}
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	switch parts[1] {
	case "pause":
		if job.State != "running" {
			writeErr(w, http.StatusConflict, "state", "当前任务不能暂停")
			return
		}
		job.State = "paused"
	case "resume":
		if job.State != "paused" && job.State != "failed" {
			writeErr(w, http.StatusConflict, "state", "当前任务不能继续")
			return
		}
		job.State = "running"
		job.Error = ""
		job.FinishedAt = 0
		job.Cursor = ""
		job.Failed = 0
		job.Done = 0
		job.BytesDone = 0
		if job.Kind == "migrate_backend" {
			_ = s.store.data.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM blobs WHERE backend_id<>?`, job.TargetID).Scan(&job.Total, &job.BytesTotal)
		}
		if job.Kind == "cleanup_old_backend" {
			where := `state IN (?,?) AND cleanup_after<=? AND source_backend_id<>?`
			args := []any{oldBackendCopyPending, oldBackendCopyFailed, time.Now().UnixMilli(), s.activeBackendID}
			if job.SourceID != "" {
				where += ` AND source_backend_id=?`
				args = append(args, job.SourceID)
			}
			_ = s.store.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM blob_backend_copies WHERE `+where, args...).Scan(&job.Total, &job.BytesTotal)
		}
		s.beginStorageActivity(job.Kind, job.ID)
		s.startStorageJobWorker(job.ID)
	case "cancel":
		if job.State == "done" || job.State == "canceled" {
			writeErr(w, http.StatusConflict, "state", "任务已结束")
			return
		}
		job.State = "canceled"
		job.FinishedAt = time.Now().UnixMilli()
		if !s.storageJobWorkerActive(job.ID) {
			s.clearStorageActivity(job.ID)
		}
	default:
		writeErr(w, http.StatusNotFound, "not_found", "操作不存在")
		return
	}
	if err := s.store.updateStorageJob(*job); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "保存任务失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}
