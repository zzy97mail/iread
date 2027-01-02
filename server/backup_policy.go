package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
)

const (
	backupPolicyKey  = "backup_policy"
	instanceIDKey    = "instance_id"
	autoBackupPrefix = "iread-auto-"
)

type BackupPolicy struct {
	Enabled          bool   `json:"enabled"`
	Frequency        string `json:"frequency"`
	Time             string `json:"time"`
	Weekday          int    `json:"weekday"`
	Timezone         string `json:"timezone"`
	RetainCount      int    `json:"retainCount"`
	RetainDays       int    `json:"retainDays"`
	MaxBytes         int64  `json:"maxBytes"`
	OffsiteBackendID string `json:"offsiteBackendId"`
	OffsitePrefix    string `json:"offsitePrefix"`
	VerifyAfterCopy  bool   `json:"verifyAfterCopy"`
	LastRunAt        int64  `json:"lastRunAt"`
	LastSuccessAt    int64  `json:"lastSuccessAt"`
	NextRunAt        int64  `json:"nextRunAt"`
	LastError        string `json:"lastError"`
	LastJobID        string `json:"lastJobId"`
}

type backupObjectInfo struct {
	Key     string
	Size    int64
	ModTime time.Time
}

type backupListBackend interface {
	List(ctx context.Context, prefix string) ([]backupObjectInfo, error)
}

func defaultBackupPolicy() BackupPolicy {
	zone := time.Local.String()
	if _, err := time.LoadLocation(zone); err != nil {
		zone = "UTC"
	}
	return BackupPolicy{Frequency: "daily", Time: "03:00", Weekday: 1, Timezone: zone}
}

func normalizeBackupPolicy(p *BackupPolicy) error {
	defaults := defaultBackupPolicy()
	if p.Frequency != "daily" && p.Frequency != "weekly" {
		p.Frequency = defaults.Frequency
	}
	if _, err := time.Parse("15:04", p.Time); err != nil {
		p.Time = defaults.Time
	}
	if p.Weekday < 1 || p.Weekday > 7 {
		p.Weekday = defaults.Weekday
	}
	if strings.TrimSpace(p.Timezone) == "" {
		p.Timezone = defaults.Timezone
	}
	if _, err := time.LoadLocation(p.Timezone); err != nil {
		return fmt.Errorf("无效时区: %s", p.Timezone)
	}
	if p.RetainCount < 0 {
		p.RetainCount = 0
	}
	if p.RetainDays < 0 {
		p.RetainDays = 0
	}
	if p.MaxBytes < 0 {
		p.MaxBytes = 0
	}
	p.OffsitePrefix = strings.Trim(p.OffsitePrefix, "/")
	p.OffsiteBackendID = strings.TrimSpace(p.OffsiteBackendID)
	return nil
}

func (s *Server) loadBackupPolicy() BackupPolicy {
	p := defaultBackupPolicy()
	raw := s.store.getSetting(backupPolicyKey, "")
	if raw == "" {
		return p
	}
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return defaultBackupPolicy()
	}
	if err := normalizeBackupPolicy(&p); err != nil {
		return defaultBackupPolicy()
	}
	return p
}

func (s *Server) saveBackupPolicy(p BackupPolicy) error {
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return s.store.setSetting(backupPolicyKey, string(raw))
}

func (s *Server) instanceID() string {
	if id := s.store.getSetting(instanceIDKey, ""); id != "" {
		return id
	}
	id := "inst_" + randomHex(8)
	_ = s.store.setSetting(instanceIDKey, id)
	return id
}

func backupWeekday(t time.Time) int {
	w := int(t.Weekday())
	if w == 0 {
		return 7
	}
	return w
}

func nextBackupRun(p BackupPolicy, now time.Time) int64 {
	if !p.Enabled {
		return 0
	}
	loc, err := time.LoadLocation(p.Timezone)
	if err != nil {
		loc = time.UTC
	}
	localNow := now.In(loc)
	parts := strings.Split(p.Time, ":")
	hour, minute := 3, 0
	if len(parts) == 2 {
		_, _ = fmt.Sscan(parts[0], &hour)
		_, _ = fmt.Sscan(parts[1], &minute)
	}
	if hour < 0 || hour > 23 {
		hour = 3
	}
	if minute < 0 || minute > 59 {
		minute = 0
	}
	candidate := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), hour, minute, 0, 0, loc)
	if p.Frequency == "weekly" {
		days := (p.Weekday - backupWeekday(localNow) + 7) % 7
		candidate = candidate.AddDate(0, 0, days)
		if !candidate.After(localNow) {
			candidate = candidate.AddDate(0, 0, 7)
		}
	} else if !candidate.After(localNow) {
		candidate = candidate.AddDate(0, 0, 1)
	}
	return candidate.UnixMilli()
}

func (s *Server) backupSchedulerLoop() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for now := range ticker.C {
		s.backupSchedulerTick(now)
	}
}

// backupSchedulerTick is separated from the loop so tests can drive the
// schedule deterministically without waiting for real wall-clock minutes.
func (s *Server) backupSchedulerTick(now time.Time) {
	p := s.loadBackupPolicy()
	if p.LastJobID != "" {
		job, err := s.store.storageJob(p.LastJobID)
		if err != nil {
			p.LastError = "读取定时备份任务失败"
			_ = s.saveBackupPolicy(p)
			return
		}
		if job != nil && (job.State == "running" || job.State == "paused") {
			return
		}
		if job != nil && job.State == "done" {
			p.LastSuccessAt = now.UnixMilli()
			p.LastError = ""
			if filename := backupFileFromJob(job); filename != "" {
				if p.OffsiteBackendID != "" {
					if copyErr := s.copyBackupOffsite(p, filename); copyErr != nil {
						p.LastError = "异地副本失败：" + copyErr.Error()
					}
				}
				if retainErr := s.applyBackupRetention(p, now); retainErr != nil && p.LastError == "" {
					p.LastError = "保留清理失败：" + retainErr.Error()
				}
			}
		} else if job != nil && job.State == "failed" {
			p.LastError = job.Error
		}
		p.LastJobID = ""
		p.NextRunAt = nextBackupRun(p, now)
		_ = s.saveBackupPolicy(p)
	}
	if !p.Enabled {
		return
	}
	if p.NextRunAt == 0 {
		p.NextRunAt = nextBackupRun(p, now)
		_ = s.saveBackupPolicy(p)
		return
	}
	if now.UnixMilli() < p.NextRunAt {
		return
	}
	if reason := s.backupBusyReason(now); reason != "" {
		p.LastError = "跳过定时备份：" + reason
		p.NextRunAt = now.Add(5 * time.Minute).UnixMilli()
		_ = s.saveBackupPolicy(p)
		return
	}
	job, err := s.startBackupJobWithTrigger("schedule")
	if err != nil {
		p.LastError = "定时备份启动失败：" + err.Error()
		p.NextRunAt = now.Add(5 * time.Minute).UnixMilli()
		_ = s.saveBackupPolicy(p)
		return
	}
	p.LastRunAt = now.UnixMilli()
	p.LastJobID = job.ID
	p.NextRunAt = nextBackupRun(p, now)
	p.LastError = ""
	_ = s.saveBackupPolicy(p)
	s.store.audit(nil, "schedule", "instance_backup_schedule", job.ID)
}

func (s *Server) backupBusyReason(now time.Time) string {
	if s.restoreActive.Load() {
		return "数据恢复进行中"
	}
	if s.storageWritesBlocked() {
		return "其他存储任务进行中"
	}
	jobs, err := s.store.activeStorageJobs()
	if err == nil && len(jobs) > 0 {
		return "已有存储任务进行中"
	}
	var count int
	_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM upload_sessions WHERE status IN (?,?) AND expires_at>? AND updated_at>?`,
		uploadSessionStatusOpen, uploadSessionStatusWork, now.UnixMilli(), now.Add(-5*time.Minute).UnixMilli()).Scan(&count)
	if count > 0 {
		return "有活跃上传会话"
	}
	return ""
}

func backupOffsitePrefix(p BackupPolicy, instanceID string) string {
	base := strings.Trim(p.OffsitePrefix, "/")
	if base == "" {
		return path.Join("iread-backups", instanceID)
	}
	return path.Join(base, "iread-backups", instanceID)
}

func (s *Server) copyBackupOffsite(p BackupPolicy, filename string) error {
	backendID := strings.TrimSpace(p.OffsiteBackendID)
	if backendID == "" {
		return nil
	}
	backend, err := s.blobBackendFor(backendID)
	if err != nil {
		return err
	}
	localPath := filepath.Join(s.backupDir(), filename)
	info, err := os.Stat(localPath)
	if err != nil {
		return err
	}
	f, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer f.Close()
	key := path.Join(backupOffsitePrefix(p, s.instanceID()), filename)
	if err := backend.Put(context.Background(), key, f, info.Size(), "application/gzip"); err != nil {
		return err
	}
	if !p.VerifyAfterCopy {
		return nil
	}
	expected, _, err := fileSHA256(localPath)
	if err != nil {
		_ = backend.Delete(context.Background(), key)
		return err
	}
	rc, err := backend.Open(context.Background(), key)
	if err != nil {
		_ = backend.Delete(context.Background(), key)
		return err
	}
	h := sha256.New()
	n, copyErr := io.Copy(h, rc)
	closeErr := rc.Close()
	if copyErr != nil || closeErr != nil || n != info.Size() || hex.EncodeToString(h.Sum(nil)) != expected {
		_ = backend.Delete(context.Background(), key)
		return errors.New("异地副本校验失败")
	}
	return nil
}

func (s *Server) retentionCandidates(p BackupPolicy, now time.Time) ([]backupFileInfo, error) {
	files, err := s.backupFiles()
	if err != nil {
		return nil, err
	}
	auto := make([]backupFileInfo, 0, len(files))
	for _, file := range files {
		if strings.HasPrefix(file.Filename, autoBackupPrefix) {
			auto = append(auto, file)
		}
	}
	sort.Slice(auto, func(i, j int) bool { return auto[i].CreatedAt > auto[j].CreatedAt })
	if len(auto) <= 1 {
		return nil, nil
	}
	remove := make([]backupFileInfo, 0)
	total := auto[0].Size
	for index := 1; index < len(auto); index++ {
		file := auto[index]
		drop := false
		if p.RetainCount > 0 && index >= p.RetainCount {
			drop = true
		}
		if p.RetainDays > 0 && now.UnixMilli()-file.CreatedAt > int64(p.RetainDays)*24*60*60*1000 {
			drop = true
		}
		if p.MaxBytes > 0 && total+file.Size > p.MaxBytes {
			drop = true
		}
		if drop {
			remove = append(remove, file)
		} else {
			total += file.Size
		}
	}
	return remove, nil
}

func (s *Server) applyBackupRetention(p BackupPolicy, now time.Time) error {
	candidates, err := s.retentionCandidates(p, now)
	if err != nil {
		return err
	}
	if len(candidates) == 0 {
		return nil
	}
	var failed []string
	for _, file := range candidates {
		if err := verifyInstanceBackup(filepath.Join(s.backupDir(), file.Filename)); err != nil {
			failed = append(failed, fmt.Sprintf("%s 校验失败: %v", file.Filename, err))
			continue
		}
		if err := os.Remove(filepath.Join(s.backupDir(), file.Filename)); err != nil {
			failed = append(failed, fmt.Sprintf("%s 删除失败: %v", file.Filename, err))
			continue
		}
		s.store.audit(nil, "schedule", "instance_backup_retention_delete", file.Filename)
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

// verifyInstanceBackup validates the archive without expanding it to disk.
// It checks the manifest, accounts snapshot, and every declared blob entry.
func verifyInstanceBackup(archivePath string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var manifest *instanceBackupManifest
	blobExpected := map[string]backupBlobInfo{}
	seenBlobs := map[string]bool{}
	accountsHash := sha256.New()
	accountsSeen := false
	for {
		header, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		name := path.Clean(filepath.ToSlash(header.Name))
		if name == "manifest.json" {
			data, err := io.ReadAll(tr)
			if err != nil {
				return err
			}
			var parsed instanceBackupManifest
			if err := json.Unmarshal(data, &parsed); err != nil {
				return err
			}
			if parsed.Format != instanceBackupFormat || parsed.Version != instanceBackupVersion {
				return errors.New("不支持的备份格式")
			}
			manifest = &parsed
			for _, blob := range parsed.Blobs {
				blobExpected[blob.Sha256] = blob
			}
			continue
		}
		if manifest == nil {
			return errors.New("备份清单不在开头")
		}
		switch {
		case name == "accounts.sqlite":
			if _, err := io.Copy(accountsHash, tr); err != nil {
				return err
			}
			accountsSeen = true
		case strings.HasPrefix(name, "blobs/"):
			parts := strings.Split(name, "/")
			if len(parts) != 4 {
				return errors.New("备份包含无效 blob 路径")
			}
			expected, ok := blobExpected[parts[3]]
			if !ok {
				return errors.New("备份包含未知 blob")
			}
			h := sha256.New()
			n, err := io.Copy(h, tr)
			if err != nil {
				return err
			}
			if n != expected.Size || hex.EncodeToString(h.Sum(nil)) != expected.Sha256 {
				return fmt.Errorf("备份文件校验失败 %s", expected.Sha256)
			}
			seenBlobs[expected.Sha256] = true
		case strings.HasPrefix(name, "users/"):
			if _, err := io.Copy(io.Discard, tr); err != nil {
				return err
			}
		default:
			return fmt.Errorf("备份包含未知条目 %q", name)
		}
	}
	if manifest == nil || !accountsSeen {
		return errors.New("备份缺少清单或账号库")
	}
	if hex.EncodeToString(accountsHash.Sum(nil)) != manifest.AccountsSHA256 {
		return errors.New("账号库校验失败")
	}
	if len(seenBlobs) != len(blobExpected) {
		return errors.New("备份缺少文件")
	}
	return nil
}

func (s *Server) listOffsiteBackups(p BackupPolicy) ([]backupFileInfo, error) {
	if strings.TrimSpace(p.OffsiteBackendID) == "" {
		return []backupFileInfo{}, nil
	}
	backend, err := s.blobBackendFor(p.OffsiteBackendID)
	if err != nil {
		return nil, err
	}
	lister, ok := backend.(backupListBackend)
	if !ok {
		return nil, errors.New("当前异地存储后端不支持列出备份")
	}
	prefix := backupOffsitePrefix(p, s.instanceID()) + "/"
	objects, err := lister.List(context.Background(), prefix)
	if err != nil {
		return nil, err
	}
	out := []backupFileInfo{}
	for _, object := range objects {
		name := path.Base(object.Key)
		if !strings.HasSuffix(name, ".tar.gz") || strings.HasPrefix(name, ".") {
			continue
		}
		out = append(out, backupFileInfo{Filename: name, Size: object.Size, CreatedAt: object.ModTime.UnixMilli()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

func (s *Server) restoreOffsiteBackup(p BackupPolicy, filename string) (map[string]any, error) {
	backend, err := s.blobBackendFor(p.OffsiteBackendID)
	if err != nil {
		return nil, err
	}
	key := path.Join(backupOffsitePrefix(p, s.instanceID()), filename)
	rc, err := backend.Open(context.Background(), key)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return s.restoreOffsiteReader(filename, rc)
}

func (s *Server) restoreOffsiteReader(filename string, rc io.Reader) (map[string]any, error) {
	if !strings.HasSuffix(filename, ".tar.gz") || filename != filepath.Base(filename) {
		return nil, errors.New("备份文件名无效")
	}
	if err := os.MkdirAll(s.backupDir(), 0o700); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(s.backupDir(), ".offsite-restore-*.tar.gz")
	if err != nil {
		return nil, err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := io.Copy(tmp, rc); err != nil {
		tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	return s.restoreInstance(filepath.Base(name))
}

func (s *Server) handleBackupPolicy(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		p := s.loadBackupPolicy()
		candidates, _ := s.retentionCandidates(p, time.Now())
		preview := make([]string, 0, len(candidates))
		for _, file := range candidates {
			preview = append(preview, file.Filename)
		}
		writeJSON(w, http.StatusOK, map[string]any{"policy": p, "retentionPreview": preview, "instanceId": s.instanceID()})
	case http.MethodPut:
		old := s.loadBackupPolicy()
		var update BackupPolicy
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		if err := json.NewDecoder(r.Body).Decode(&update); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "备份策略参数无效")
			return
		}
		if err := normalizeBackupPolicy(&update); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if strings.TrimSpace(update.OffsiteBackendID) != "" {
			row, err := s.store.storageBackendRow(update.OffsiteBackendID)
			if err != nil || row == nil {
				writeErr(w, http.StatusBadRequest, "bad_backend", "异地副本存储后端不存在")
				return
			}
		}
		update.LastRunAt = old.LastRunAt
		update.LastSuccessAt = old.LastSuccessAt
		update.LastError = old.LastError
		update.LastJobID = old.LastJobID
		update.NextRunAt = nextBackupRun(update, time.Now())
		if err := s.saveBackupPolicy(update); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "保存备份策略失败")
			return
		}
		s.store.audit(nil, "admin", "backup_policy_update", fmt.Sprintf("enabled=%v frequency=%s", update.Enabled, update.Frequency))
		writeJSON(w, http.StatusOK, map[string]any{"policy": update})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleOffsiteBackups(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	p := s.loadBackupPolicy()
	if strings.TrimSpace(p.OffsiteBackendID) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"configured": false, "backups": []backupFileInfo{}})
		return
	}
	backups, err := s.listOffsiteBackups(p)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "offsite_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "backendId": p.OffsiteBackendID, "prefix": backupOffsitePrefix(p, s.instanceID()), "backups": backups})
}

func (s *Server) handleOffsiteBackupByFilename(w http.ResponseWriter, r *http.Request) {
	name, action, ok := backupFilenameFromPath(r.URL.Path, "/api/admin/backups/offsite/")
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "备份不存在")
		return
	}
	p := s.loadBackupPolicy()
	if strings.TrimSpace(p.OffsiteBackendID) == "" {
		writeErr(w, http.StatusBadRequest, "offsite_not_configured", "尚未配置异地副本")
		return
	}
	backend, err := s.blobBackendFor(p.OffsiteBackendID)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "offsite_error", err.Error())
		return
	}
	key := path.Join(backupOffsitePrefix(p, s.instanceID()), name)
	rc, err := backend.Open(context.Background(), key)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not_found", "异地备份不存在")
		return
	}
	defer rc.Close()
	if action == "restore" {
		if r.Method != http.MethodPost {
			methodNotAllowed(w)
			return
		}
		result, err := s.restoreOffsiteReader(name, rc)
		if err != nil {
			writeErr(w, http.StatusConflict, "restore_failed", err.Error())
			return
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	tmp, err := os.CreateTemp(s.backupDir(), ".offsite-download-*.tar.gz")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法下载异地备份")
		return
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := io.Copy(tmp, rc); err != nil {
		tmp.Close()
		writeErr(w, http.StatusBadGateway, "offsite_error", "下载异地备份失败")
		return
	}
	if err := tmp.Close(); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "下载异地备份失败")
		return
	}
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	http.ServeFile(w, r, tmpName)
}

// List implementations for optional offsite support.
func (b *localBackend) List(_ context.Context, prefix string) ([]backupObjectInfo, error) {
	prefix = strings.TrimPrefix(path.Clean("/"+prefix), "/")
	out := []backupObjectInfo{}
	err := filepath.WalkDir(b.dir, func(full string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(b.dir, full)
		if err != nil {
			return err
		}
		key := filepath.ToSlash(rel)
		if !strings.HasPrefix(key, prefix) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		out = append(out, backupObjectInfo{Key: key, Size: info.Size(), ModTime: info.ModTime()})
		return nil
	})
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	return out, err
}

func (b *webdavBackend) List(_ context.Context, prefix string) ([]backupObjectInfo, error) {
	prefix = strings.Trim(prefix, "/")
	entries, err := b.client.ReadDir(b.key(prefix))
	if err != nil {
		return nil, err
	}
	out := []backupObjectInfo{}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		out = append(out, backupObjectInfo{Key: path.Join(prefix, entry.Name()), Size: entry.Size(), ModTime: entry.ModTime()})
	}
	return out, nil
}

func (b *s3Backend) List(ctx context.Context, prefix string) ([]backupObjectInfo, error) {
	objects := b.client.ListObjects(ctx, b.bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true})
	out := []backupObjectInfo{}
	for object := range objects {
		if object.Err != nil {
			return nil, object.Err
		}
		out = append(out, backupObjectInfo{Key: object.Key, Size: object.Size, ModTime: object.LastModified})
	}
	return out, nil
}

func logBackupSchedulerError(err error) {
	if err != nil {
		log.Printf("backup scheduler: %v", err)
	}
}
