package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

type moveUsersRootPayload struct {
	TargetRoot string `json:"targetRoot"`
}

func validateMoveRootTarget(oldRoot, target string) error {
	if !filepath.IsAbs(target) {
		return errors.New("请填写绝对目录路径")
	}
	target = filepath.Clean(target)
	if target == filepath.Clean(oldRoot) {
		return errors.New("unchanged")
	}
	if nestedPath(oldRoot, target) || nestedPath(target, oldRoot) {
		return errors.New("新旧目录不能互相包含")
	}
	if entries, err := os.ReadDir(target); err == nil && len(entries) > 0 {
		return errors.New("目标目录非空，请选择空目录或新建目录")
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (s *Server) startMoveRootJob(target string) (*StorageJob, error) {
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
	oldRoot := s.files.Root()
	if err := validateMoveRootTarget(oldRoot, target); err != nil {
		return nil, err
	}
	target = filepath.Clean(target)
	if err := os.MkdirAll(target, 0o755); err != nil {
		return nil, errors.New("无法创建目标目录")
	}
	files, bytes, err := dirStats(oldRoot)
	if err != nil {
		return nil, err
	}
	payload, _ := json.Marshal(moveUsersRootPayload{TargetRoot: target})
	now := time.Now().UnixMilli()
	job := StorageJob{
		ID: "job_" + randomHex(10), Kind: "move_users_root", State: "running",
		SourceID: s.activeBackendID, Payload: string(payload), Total: files, BytesTotal: bytes,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := s.store.insertStorageJob(job); err != nil {
		return nil, err
	}
	s.beginStorageActivity(job.Kind, job.ID)
	s.startStorageJobWorker(job.ID)
	s.store.audit(nil, "admin", "users_root_migration_start", target)
	return &job, nil
}

func (s *Server) runMoveRootJob(job *StorageJob) {
	current, err := s.store.storageJob(job.ID)
	if err != nil || current == nil {
		s.clearStorageActivity(job.ID)
		return
	}
	if current.State == "paused" {
		return
	}
	if current.State != "running" {
		s.clearStorageActivity(job.ID)
		return
	}
	var payload moveUsersRootPayload
	if err := json.Unmarshal([]byte(current.Payload), &payload); err != nil || payload.TargetRoot == "" {
		s.failStorageJob(current, "迁移目标目录无效")
		return
	}
	target := filepath.Clean(payload.TargetRoot)
	oldRoot := s.files.Root()
	if filepath.Clean(oldRoot) == target {
		// The previous process switched the setting and then exited before it
		// could mark the job done. The new root is already active.
		current.State = "done"
		current.Done = current.Total
		current.BytesDone = current.BytesTotal
		current.FinishedAt = time.Now().UnixMilli()
		_ = s.store.updateStorageJob(*current)
		s.clearStorageActivity(job.ID)
		return
	}
	if err := validateMoveRootTarget(oldRoot, target); err != nil && err.Error() != "目标目录非空，请选择空目录或新建目录" {
		s.failStorageJob(current, err.Error())
		return
	}
	// Hold the storage write lock and every user-content lock while copying.
	// New requests see read-only mode via storageActivity; waiting for in-flight
	// writes makes the copied tree a consistent snapshot.
	s.storageMu.Lock()
	for i := range s.uploadLocks {
		s.uploadLocks[i].Lock()
	}
	for i := range s.contentLocks {
		s.contentLocks[i].Lock()
	}
	defer func() {
		for i := len(s.contentLocks) - 1; i >= 0; i-- {
			s.contentLocks[i].Unlock()
		}
		for i := len(s.uploadLocks) - 1; i >= 0; i-- {
			s.uploadLocks[i].Unlock()
		}
		s.storageMu.Unlock()
	}()
	latest, err := s.store.storageJob(job.ID)
	if err != nil || latest == nil || latest.State != "running" {
		return
	}
	startFiles, startBytes, _ := dirStats(oldRoot)
	latest.Total = startFiles
	latest.BytesTotal = startBytes
	if err := os.MkdirAll(target, 0o755); err != nil {
		s.failStorageJob(latest, "无法创建目标目录")
		return
	}
	if err := copyDir(oldRoot, target); err != nil {
		s.failStorageJob(latest, "复制用户目录失败: "+err.Error())
		return
	}
	if err := verifyCopiedDir(oldRoot, target); err != nil {
		s.failStorageJob(latest, "用户目录校验失败: "+err.Error())
		return
	}
	// A pause/cancel can arrive while the copy is running. Never switch the
	// root out from under a paused job; a later resume will verify again.
	latest, err = s.store.storageJob(job.ID)
	if err != nil || latest == nil || latest.State != "running" {
		return
	}
	if err := s.store.setSetting("user_data_dir", target); err != nil {
		s.failStorageJob(latest, "保存用户目录设置失败")
		return
	}
	s.files.SetRoot(target)
	activeKind := ""
	activeLocalDir := ""
	if row, _ := s.store.storageBackendRow(s.activeBackendID); row != nil {
		activeKind = row.Kind
		if row.Kind == "local" {
			if cfg, err := decryptStorageConfig(s.configKey, row.ConfigEnc); err == nil {
				activeLocalDir = effectiveLocalDir(cfg, oldRoot)
			}
		}
	}
	if activeKind == "" {
		activeKind = s.cfg.StorageBackend
	}
	// A local backend with an explicit localDir outside usersRoot keeps its
	// blob directory when only the metadata root moves. The legacy empty
	// localDir follows usersRoot and therefore moves with it.
	moveLocalBlobs := activeKind == "local" || activeKind == ""
	if activeKind == "local" && activeLocalDir != "" && filepath.Clean(activeLocalDir) != filepath.Clean(oldRoot) {
		moveLocalBlobs = false
	}
	s.blobPoolMu.Lock()
	if moveLocalBlobs {
		s.cfg.StorageLocalDir = target
		s.blobs = &localBackend{dir: target}
		if s.activeBackendID != "" {
			s.blobPool = map[string]BlobBackend{s.activeBackendID: s.blobs}
		} else {
			s.blobPool = nil
		}
	} else if activeKind != "local" {
		s.blobPool = nil
	}
	s.blobPoolMu.Unlock()
	latest.State = "done"
	latest.Done = latest.Total
	latest.BytesDone = latest.BytesTotal
	latest.FinishedAt = time.Now().UnixMilli()
	_ = s.store.updateStorageJob(*latest)
	s.clearStorageActivity(job.ID)
	s.store.audit(nil, "admin", "users_root_migrated", target)
}
