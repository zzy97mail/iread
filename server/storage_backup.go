package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const instanceBackupFormat = "iread-instance"
const instanceBackupVersion = 1

type backupBlobInfo struct {
	ID        string `json:"id"`
	UserID    int64  `json:"userId"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Sha256    string `json:"sha256"`
	Size      int64  `json:"size"`
	CreatedAt int64  `json:"createdAt"`
}

type instanceBackupManifest struct {
	Format         string           `json:"format"`
	Version        int              `json:"version"`
	CreatedAt      int64            `json:"createdAt"`
	Users          []int64          `json:"users"`
	Blobs          []backupBlobInfo `json:"blobs"`
	AccountsSHA256 string           `json:"accountsSha256"`
	AppVersion     string           `json:"appVersion"`
	BackendKind    string           `json:"backendKind,omitempty"`
}

func (m instanceBackupManifest) BlobsSize() int64 {
	var total int64
	for _, blob := range m.Blobs {
		total += blob.Size
	}
	return total
}

type backupFileInfo struct {
	Filename  string `json:"filename"`
	Size      int64  `json:"size"`
	CreatedAt int64  `json:"createdAt"`
}

func backupTriggerFromJob(job *StorageJob) string {
	var payload struct {
		Trigger string `json:"trigger"`
	}
	_ = json.Unmarshal([]byte(job.Payload), &payload)
	if payload.Trigger == "schedule" {
		return "schedule"
	}
	return "manual"
}

func backupFileFromJob(job *StorageJob) string {
	var payload struct {
		File string `json:"file"`
	}
	_ = json.Unmarshal([]byte(job.Payload), &payload)
	return payload.File
}

func (s *Server) backupDir() string { return filepath.Join(s.cfg.DataDir, "backups") }

func (s *Server) cleanupBackupTemp() {
	// Leftover extraction directories from an interrupted restore are safe to
	// remove; live restored users directories are named restored-users-* and are
	// deliberately not touched here.
	entries, _ := os.ReadDir(s.cfg.DataDir)
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), "restore-tmp-") {
			_ = os.RemoveAll(filepath.Join(s.cfg.DataDir, entry.Name()))
		}
	}
	entries, err := os.ReadDir(s.backupDir())
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".build-") || strings.HasPrefix(name, ".tmp-") || strings.HasPrefix(name, ".upload-") {
			_ = os.RemoveAll(filepath.Join(s.backupDir(), name))
		}
	}
}

func (s *Server) backupFiles() ([]backupFileInfo, error) {
	entries, err := os.ReadDir(s.backupDir())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []backupFileInfo{}, nil
		}
		return nil, err
	}
	out := []backupFileInfo{}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".tar.gz") || strings.HasPrefix(name, ".") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		out = append(out, backupFileInfo{Filename: name, Size: info.Size(), CreatedAt: info.ModTime().UnixMilli()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Filename > out[j].Filename })
	return out, nil
}

func quoteSQLitePath(path string) string {
	return "'" + strings.ReplaceAll(path, "'", "''") + "'"
}

func (s *Server) snapshotAccounts(dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	_ = os.Remove(dest)
	_, err := s.store.db.Exec(`VACUUM INTO ` + quoteSQLitePath(dest))
	return err
}

func backupUsersFromSnapshot(path string) ([]int64, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.Query(`SELECT id FROM users ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []int64{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func fileSHA256(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, err
}

func excludedFromInstanceBackup(rel string) bool {
	rel = filepath.ToSlash(rel)
	if strings.HasPrefix(rel, "cache/") || strings.HasPrefix(rel, "backups/") ||
		strings.HasPrefix(rel, "books/files/") || strings.HasPrefix(rel, "fonts/files/") {
		return true
	}
	if rel == "books/blobs.json" || rel == "fonts/blobs.json" {
		return true
	}
	for _, part := range strings.Split(rel, "/") {
		if strings.HasPrefix(part, ".tmp-") {
			return true
		}
	}
	return false
}

func writeTarBytes(tw *tar.Writer, name string, data []byte, mode int64, at time.Time) error {
	header := &tar.Header{Name: name, Mode: mode, Size: int64(len(data)), ModTime: at}
	if err := tw.WriteHeader(header); err != nil {
		return err
	}
	_, err := tw.Write(data)
	return err
}

func writeTarReader(tw *tar.Writer, name string, size int64, mode int64, at time.Time, source io.Reader) (string, error) {
	header := &tar.Header{Name: name, Mode: mode, Size: size, ModTime: at}
	if err := tw.WriteHeader(header); err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tw, h), source)
	if err != nil {
		return "", err
	}
	if n != size {
		return "", fmt.Errorf("short read for %s: %d != %d", name, n, size)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Server) startBackupJob() (*StorageJob, error) {
	return s.startBackupJobWithTrigger("manual")
}

func (s *Server) startBackupJobWithTrigger(trigger string) (*StorageJob, error) {
	if s.restoreActive.Load() {
		return nil, errors.New("数据恢复进行中")
	}
	activeJobs, err := s.store.activeStorageJobs()
	if err != nil {
		return nil, err
	}
	if len(activeJobs) > 0 || s.storageWritesBlocked() {
		return nil, errors.New("已有存储任务进行中")
	}
	var total, bytes int64
	if err := s.store.data.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM blobs`).Scan(&total, &bytes); err != nil {
		return nil, err
	}
	if trigger != "schedule" {
		trigger = "manual"
	}
	now := time.Now().UnixMilli()
	payload, _ := json.Marshal(map[string]any{"trigger": trigger})
	job := StorageJob{ID: "job_" + randomHex(10), Kind: "backup_instance", State: "running", SourceID: s.activeBackendID, Payload: string(payload), Total: total, BytesTotal: bytes, CreatedAt: now, UpdatedAt: now}
	if err := s.store.insertStorageJob(job); err != nil {
		return nil, err
	}
	s.beginStorageActivity(job.Kind, job.ID)
	s.startStorageJobWorker(job.ID)
	s.store.audit(nil, "admin", "instance_backup_start", job.ID)
	return &job, nil
}

func (s *Server) runBackupJob(job *StorageJob) {
	trigger := backupTriggerFromJob(job)
	root := filepath.Join(s.backupDir(), ".build-"+job.ID)
	if err := os.MkdirAll(root, 0o700); err != nil {
		s.failStorageJob(job, "无法创建备份临时目录")
		return
	}
	defer os.RemoveAll(root)
	accounts := filepath.Join(root, "accounts.sqlite")
	if err := s.snapshotAccounts(accounts); err != nil {
		s.failStorageJob(job, "无法创建账号库快照: "+err.Error())
		return
	}
	users, err := backupUsersFromSnapshot(accounts)
	if err != nil {
		s.failStorageJob(job, "无法读取账号快照: "+err.Error())
		return
	}
	accountsSHA, _, err := fileSHA256(accounts)
	if err != nil {
		s.failStorageJob(job, "无法校验账号快照")
		return
	}
	rows, err := s.store.data.Query(`SELECT id,user_id,sha256,size,name,kind,created_at,backend_id FROM blobs ORDER BY user_id,created_at,id`)
	if err != nil {
		s.failStorageJob(job, "无法读取文件清单")
		return
	}
	blobs := []backupBlobInfo{}
	for rows.Next() {
		var b backupBlobInfo
		var backendID string
		if err := rows.Scan(&b.ID, &b.UserID, &b.Sha256, &b.Size, &b.Name, &b.Kind, &b.CreatedAt, &backendID); err != nil {
			rows.Close()
			s.failStorageJob(job, "无法读取文件清单")
			return
		}
		blobs = append(blobs, b)
	}
	rows.Close()
	manifest := instanceBackupManifest{
		Format: instanceBackupFormat, Version: instanceBackupVersion, CreatedAt: time.Now().UnixMilli(),
		Users: users, Blobs: blobs, AccountsSHA256: accountsSHA, AppVersion: ireadAppVersion, BackendKind: s.cfg.StorageBackend,
	}
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		s.failStorageJob(job, "无法生成备份清单")
		return
	}
	tmpPath := filepath.Join(s.backupDir(), ".tmp-"+job.ID+".tar.gz")
	prefix := "iread-instance"
	if trigger == "schedule" {
		prefix = "iread-auto"
	}
	finalName := fmt.Sprintf("%s-%s-%s.tar.gz", prefix, time.Now().UTC().Format("20060102-150405"), strings.TrimPrefix(job.ID, "job_")[:8])
	finalPath := filepath.Join(s.backupDir(), finalName)
	if err := os.MkdirAll(s.backupDir(), 0o700); err != nil {
		s.failStorageJob(job, "无法创建备份目录")
		return
	}
	out, err := os.Create(tmpPath)
	if err != nil {
		s.failStorageJob(job, "无法创建备份文件")
		return
	}
	cleanup := func() { out.Close(); _ = os.Remove(tmpPath) }
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)
	if err := writeTarBytes(tw, "manifest.json", manifestBytes, 0o600, time.Now()); err != nil {
		cleanup()
		s.failStorageJob(job, "无法写入备份清单")
		return
	}
	accountInfo, err := os.Stat(accounts)
	if err != nil {
		cleanup()
		s.failStorageJob(job, "无法读取账号快照")
		return
	}
	af, err := os.Open(accounts)
	if err != nil {
		cleanup()
		s.failStorageJob(job, "无法读取账号快照")
		return
	}
	_, copyErr := writeTarReader(tw, "accounts.sqlite", accountInfo.Size(), 0o600, accountInfo.ModTime(), af)
	af.Close()
	if copyErr != nil {
		cleanup()
		s.failStorageJob(job, "无法写入账号快照")
		return
	}
	for _, uid := range users {
		userRoot := s.files.UserDir(uid)
		if _, err := os.Stat(userRoot); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			cleanup()
			s.failStorageJob(job, "无法读取用户目录")
			return
		}
		walkErr := filepath.WalkDir(userRoot, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() {
				return nil
			}
			rel, err := filepath.Rel(userRoot, path)
			if err != nil {
				return err
			}
			if excludedFromInstanceBackup(rel) {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			f, err := os.Open(path)
			if err != nil {
				return err
			}
			defer f.Close()
			name := "users/" + strconv.FormatInt(uid, 10) + "/" + filepath.ToSlash(rel)
			if err := tw.WriteHeader(&tar.Header{Name: name, Mode: int64(info.Mode().Perm()), Size: info.Size(), ModTime: info.ModTime()}); err != nil {
				return err
			}
			_, err = io.Copy(tw, f)
			return err
		})
		if walkErr != nil {
			cleanup()
			s.failStorageJob(job, "用户文件写入备份失败")
			return
		}
	}
	for i, b := range blobs {
		current, err := s.store.storageJob(job.ID)
		if err != nil || current == nil {
			cleanup()
			s.clearStorageActivity(job.ID)
			return
		}
		for current.State == "paused" {
			time.Sleep(350 * time.Millisecond)
			current, err = s.store.storageJob(job.ID)
			if err != nil || current == nil {
				cleanup()
				s.clearStorageActivity(job.ID)
				return
			}
		}
		if current.State != "running" {
			cleanup()
			s.clearStorageActivity(job.ID)
			return
		}
		backendID := s.activeBackendID
		_ = s.store.data.QueryRow(`SELECT backend_id FROM blobs WHERE id=?`, b.ID).Scan(&backendID)
		key, keyErr := s.storageBlobKeyFor(backendID, b.UserID, b.Kind, b.Sha256)
		if keyErr != nil {
			cleanup()
			s.failStorageJob(job, "无法解析备份文件位置")
			return
		}
		be, beErr := s.blobBackendFor(backendID)
		if beErr != nil {
			cleanup()
			s.failStorageJob(job, "无法打开备份源存储")
			return
		}
		rc, openErr := be.Open(context.Background(), key)
		if openErr != nil {
			cleanup()
			s.failStorageJob(job, fmt.Sprintf("读取文件失败 %s", b.Sha256))
			return
		}
		name := fmt.Sprintf("blobs/%d/%s/%s", b.UserID, b.Kind, b.Sha256)
		sha, copyErr := writeTarReader(tw, name, b.Size, 0o600, time.UnixMilli(b.CreatedAt), rc)
		rc.Close()
		if copyErr != nil || sha != b.Sha256 {
			cleanup()
			s.failStorageJob(job, fmt.Sprintf("文件校验失败 %s", b.Sha256))
			return
		}
		current.Done = int64(i + 1)
		current.BytesDone += b.Size
		current.UpdatedAt = time.Now().UnixMilli()
		_ = s.store.updateStorageJob(*current)
	}
	if err := tw.Close(); err != nil {
		cleanup()
		s.failStorageJob(job, "无法结束备份归档")
		return
	}
	if err := gz.Close(); err != nil {
		cleanup()
		s.failStorageJob(job, "无法结束备份压缩")
		return
	}
	if err := out.Sync(); err != nil {
		cleanup()
		s.failStorageJob(job, "无法写入备份文件")
		return
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmpPath)
		s.failStorageJob(job, "无法关闭备份文件")
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		s.failStorageJob(job, "无法保存备份文件")
		return
	}
	current, _ := s.store.storageJob(job.ID)
	if current != nil {
		current.State = "done"
		current.Done = int64(len(blobs))
		current.BytesDone = job.BytesTotal
		current.FinishedAt = time.Now().UnixMilli()
		payload, _ := json.Marshal(map[string]any{"file": finalName, "trigger": trigger})
		current.Payload = string(payload)
		_ = s.store.updateStorageJob(*current)
	}
	s.clearStorageActivity(job.ID)
	s.store.audit(nil, "admin", "instance_backup_done", finalName)
}

func (s *Server) handleBackupUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.storageWritesBlocked() || s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务或数据恢复进行中，暂时不能上传备份")
		return
	}
	if err := os.MkdirAll(s.backupDir(), 0o700); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建备份目录")
		return
	}
	tmp, err := os.CreateTemp(s.backupDir(), ".upload-*")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法保存上传备份")
		return
	}
	tmpName := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpName) }
	size, copyErr := io.Copy(tmp, r.Body)
	closeErr := tmp.Close()
	if copyErr != nil || closeErr != nil {
		cleanup()
		writeErr(w, http.StatusBadRequest, "upload_failed", "上传备份失败或文件过大")
		return
	}
	if size == 0 {
		cleanup()
		writeErr(w, http.StatusBadRequest, "empty_backup", "上传的备份为空")
		return
	}
	f, err := os.Open(tmpName)
	if err != nil {
		cleanup()
		writeErr(w, http.StatusInternalServerError, "io_error", "读取上传备份失败")
		return
	}
	magic := make([]byte, 2)
	_, readErr := io.ReadFull(f, magic)
	f.Close()
	if readErr != nil || magic[0] != 0x1f || magic[1] != 0x8b {
		cleanup()
		writeErr(w, http.StatusBadRequest, "not_gzip", "备份文件不是有效的 tar.gz 归档")
		return
	}
	filename := fmt.Sprintf("iread-upload-%s-%s.tar.gz", time.Now().UTC().Format("20060102-150405"), randomHex(6))
	if err := os.Rename(tmpName, filepath.Join(s.backupDir(), filename)); err != nil {
		cleanup()
		writeErr(w, http.StatusInternalServerError, "io_error", "无法保存上传备份")
		return
	}
	s.store.audit(nil, "admin", "instance_backup_upload", filename)
	writeJSON(w, http.StatusCreated, map[string]any{"filename": filename, "size": size})
}

func (s *Server) handleBackups(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		files, err := s.backupFiles()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "io_error", "读取备份列表失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"backups": files, "busy": s.storageWritesBlocked(), "restoring": s.restoreActive.Load()})
	case http.MethodPost:
		job, err := s.startBackupJob()
		if err != nil {
			writeErr(w, http.StatusConflict, "storage_job", err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
	default:
		methodNotAllowed(w)
	}
}

func backupFilenameFromPath(pathValue, prefix string) (string, string, bool) {
	rest := strings.TrimPrefix(pathValue, prefix)
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) == 0 || len(parts) > 2 {
		return "", "", false
	}
	name := parts[0]
	if name == "" || name != filepath.Base(name) || strings.Contains(name, "\\") || !strings.HasSuffix(name, ".tar.gz") {
		return "", "", false
	}
	action := ""
	if len(parts) == 2 {
		action = parts[1]
	}
	if action != "" && action != "restore" {
		return "", "", false
	}
	return name, action, true
}

func (s *Server) handleBackupByFilename(w http.ResponseWriter, r *http.Request) {
	name, action, ok := backupFilenameFromPath(r.URL.Path, "/api/admin/backups/")
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "备份不存在")
		return
	}
	archivePath := filepath.Join(s.backupDir(), name)
	if action == "restore" {
		if r.Method != http.MethodPost {
			methodNotAllowed(w)
			return
		}
		result, err := s.restoreInstance(name)
		if err != nil {
			writeErr(w, http.StatusConflict, "restore_failed", err.Error())
			return
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	switch r.Method {
	case http.MethodGet:
		info, err := os.Stat(archivePath)
		if err != nil || info.IsDir() {
			writeErr(w, http.StatusNotFound, "not_found", "备份不存在")
			return
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
		http.ServeFile(w, r, archivePath)
	case http.MethodDelete:
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务进行中，暂时不能删除备份")
			return
		}
		if err := os.Remove(archivePath); err != nil {
			writeErr(w, http.StatusNotFound, "not_found", "备份不存在")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		methodNotAllowed(w)
	}
}

func extractInstanceBackup(archivePath, dest string) (*instanceBackupManifest, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		header, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		name := path.Clean(filepath.ToSlash(header.Name))
		if name == "." || strings.HasPrefix(name, "/") || strings.HasPrefix(name, "../") || strings.Contains(name, "/../") || name == ".." {
			return nil, errors.New("备份包含不安全路径")
		}
		allowed := name == "manifest.json" || name == "accounts.sqlite" || strings.HasPrefix(name, "users/") || strings.HasPrefix(name, "blobs/")
		if !allowed {
			return nil, fmt.Errorf("备份包含未知条目 %q", name)
		}
		target := filepath.Join(dest, filepath.FromSlash(name))
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o700); err != nil {
				return nil, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return nil, err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
			if err != nil {
				return nil, err
			}
			_, copyErr := io.CopyN(out, tr, header.Size)
			closeErr := out.Close()
			if copyErr != nil {
				return nil, copyErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
		default:
			return nil, errors.New("备份包含不支持的条目类型")
		}
	}
	raw, err := os.ReadFile(filepath.Join(dest, "manifest.json"))
	if err != nil {
		return nil, errors.New("备份缺少清单")
	}
	var manifest instanceBackupManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, errors.New("备份清单损坏")
	}
	if manifest.Format != instanceBackupFormat || manifest.Version != instanceBackupVersion {
		return nil, errors.New("不支持的备份格式版本")
	}
	accounts := filepath.Join(dest, "accounts.sqlite")
	sha, _, err := fileSHA256(accounts)
	if err != nil || sha != manifest.AccountsSHA256 {
		return nil, errors.New("账号库校验失败")
	}
	for _, blob := range manifest.Blobs {
		pathName := filepath.Join(dest, "blobs", strconv.FormatInt(blob.UserID, 10), blob.Kind, blob.Sha256)
		sha, size, err := fileSHA256(pathName)
		if err != nil {
			return nil, fmt.Errorf("备份缺少文件 %s", blob.Sha256)
		}
		if size != blob.Size || sha != blob.Sha256 {
			return nil, fmt.Errorf("备份文件校验失败 %s", blob.Sha256)
		}
	}
	return &manifest, nil
}

func restoreBlobToBackend(ctx context.Context, be BlobBackend, key, filePath, sha string, size int64, kind, name string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := be.Put(ctx, key, f, size, contentTypeFor(kind, name)); err != nil {
		return err
	}
	rc, err := be.Open(ctx, key)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	n, err := io.Copy(h, rc)
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != sha {
		return errors.New("恢复后的文件校验失败")
	}
	return nil
}

func writeRestoredBlobIndexes(files *UserFolders, manifest *instanceBackupManifest, activeID string) error {
	byUserKind := map[int64]map[string][]BlobMeta{}
	users := map[int64]bool{}
	for _, uid := range manifest.Users {
		users[uid] = true
	}
	for _, blob := range manifest.Blobs {
		users[blob.UserID] = true
		if byUserKind[blob.UserID] == nil {
			byUserKind[blob.UserID] = map[string][]BlobMeta{}
		}
		byUserKind[blob.UserID][blob.Kind] = append(byUserKind[blob.UserID][blob.Kind], BlobMeta{
			ID: blob.ID, Name: blob.Name, Kind: blob.Kind, Sha256: blob.Sha256, Size: blob.Size, CreatedAt: blob.CreatedAt, BackendID: activeID,
		})
	}
	for uid := range users {
		if err := files.EnsureUser(uid); err != nil {
			return err
		}
		for _, kind := range []string{"book", "font"} {
			rows := byUserKind[uid][kind]
			if rows == nil {
				rows = []BlobMeta{}
			}
			encoded, err := json.MarshalIndent(rows, "", "  ")
			if err != nil {
				return err
			}
			if err := atomicWrite(filepath.Join(files.UserDir(uid), kind+"s", "blobs.json"), encoded); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Server) restoreInstance(filename string) (map[string]any, error) {
	if s.restoreActive.Load() {
		return nil, errors.New("数据恢复进行中")
	}
	s.restoreActive.Store(true)
	s.restoreMu.Lock()
	defer func() {
		s.restoreMu.Unlock()
		s.restoreActive.Store(false)
	}()
	if s.storageWritesBlocked() {
		return nil, errors.New("存储任务进行中，不能恢复")
	}
	activeJobs, err := s.store.activeStorageJobs()
	if err != nil {
		return nil, err
	}
	if len(activeJobs) > 0 {
		return nil, errors.New("存储任务进行中，不能恢复")
	}
	archivePath := filepath.Join(s.backupDir(), filename)
	if _, err := os.Stat(archivePath); err != nil {
		return nil, errors.New("备份文件不存在")
	}
	activeID := s.activeBackendID
	activeRow, err := s.store.storageBackendRow(activeID)
	if err != nil || activeRow == nil {
		return nil, errors.New("当前存储后端不存在")
	}
	activeCfg, err := decryptStorageConfig(s.configKey, activeRow.ConfigEnc)
	if err != nil {
		return nil, errors.New("无法读取当前存储配置")
	}
	if err := s.testStorageBackend(activeRow.Kind, activeCfg); err != nil {
		return nil, errors.New("当前存储后端不可用: " + err.Error())
	}
	currentRows, err := s.store.storageBackendRows()
	if err != nil {
		return nil, err
	}
	oldRoot := s.files.Root()
	oldMaxSeq := s.store.maxSeq()
	tmpDir, err := os.MkdirTemp(s.cfg.DataDir, "restore-tmp-")
	if err != nil {
		return nil, errors.New("无法创建恢复临时目录")
	}
	cleanupTmp := func() { _ = os.RemoveAll(tmpDir) }
	defer cleanupTmp()
	manifest, err := extractInstanceBackup(archivePath, tmpDir)
	if err != nil {
		return nil, err
	}
	finalUsers := filepath.Join(s.cfg.DataDir, "restored-users-"+randomHex(8))
	finalUsersAbs, err := filepath.Abs(finalUsers)
	if err != nil {
		return nil, err
	}
	cleanupFinal := func() { _ = os.RemoveAll(finalUsersAbs) }
	success := false
	defer func() {
		if !success {
			cleanupFinal()
		}
	}()
	if srcUsers := filepath.Join(tmpDir, "users"); func() bool {
		if _, err := os.Stat(srcUsers); err == nil {
			return true
		}
		return false
	}() {
		if err := os.Rename(srcUsers, finalUsersAbs); err != nil {
			return nil, errors.New("无法准备恢复后的用户目录")
		}
	} else if err := os.MkdirAll(finalUsersAbs, 0o700); err != nil {
		return nil, errors.New("无法创建恢复后的用户目录")
	}
	if err := os.Chmod(finalUsersAbs, 0o700); err != nil {
		return nil, err
	}
	// Restore blobs into the current active backend.
	if activeRow.Kind == "local" {
		local := &localBackend{dir: finalUsersAbs}
		for _, blob := range manifest.Blobs {
			src := filepath.Join(tmpDir, "blobs", strconv.FormatInt(blob.UserID, 10), blob.Kind, blob.Sha256)
			key := blobKey(blob.UserID, blob.Kind, blob.Sha256)
			if err := restoreBlobToBackend(context.Background(), local, key, src, blob.Sha256, blob.Size, blob.Kind, blob.Name); err != nil {
				return nil, err
			}
		}
	} else {
		be, err := s.blobBackendFor(activeID)
		if err != nil {
			return nil, errors.New("无法打开当前存储后端")
		}
		for _, blob := range manifest.Blobs {
			src := filepath.Join(tmpDir, "blobs", strconv.FormatInt(blob.UserID, 10), blob.Kind, blob.Sha256)
			key, err := s.storageBlobKeyFor(activeID, blob.UserID, blob.Kind, blob.Sha256)
			if err != nil {
				return nil, err
			}
			if err := restoreBlobToBackend(context.Background(), be, key, src, blob.Sha256, blob.Size, blob.Kind, blob.Name); err != nil {
				return nil, err
			}
		}
	}
	restoredFiles := NewUserFolders(finalUsersAbs)
	if err := writeRestoredBlobIndexes(restoredFiles, manifest, activeID); err != nil {
		return nil, errors.New("无法写回文件索引")
	}
	// Build a restored account database that keeps this instance's storage
	// configuration and points users at the restored directory.
	restoredAccounts := filepath.Join(tmpDir, "accounts.sqlite")
	stageStore, err := openDB(restoredAccounts)
	if err != nil {
		return nil, errors.New("无法打开备份账号库")
	}
	tx, err := stageStore.db.Begin()
	if err != nil {
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM storage_backends`); err != nil {
		tx.Rollback()
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	for _, row := range currentRows {
		if _, err := tx.Exec(`INSERT INTO storage_backends(id,kind,name,config_enc,created_at,updated_at) VALUES(?,?,?,?,?,?)`, row.ID, row.Kind, row.Name, row.ConfigEnc, row.CreatedAt, row.UpdatedAt); err != nil {
			tx.Rollback()
			stageStore.db.Close()
			stageStore.data.Close()
			return nil, err
		}
	}
	if _, err := tx.Exec(`DELETE FROM storage_jobs`); err != nil {
		tx.Rollback()
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	if err := stageStore.setSetting("active_storage_backend", activeID); err != nil {
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	if err := stageStore.setSetting("user_data_dir", finalUsersAbs); err != nil {
		stageStore.db.Close()
		stageStore.data.Close()
		return nil, err
	}
	_ = stageStore.data.Close()
	_ = stageStore.db.Close()
	os.Remove(restoredAccounts + "-wal")
	os.Remove(restoredAccounts + "-shm")

	preRestoreName := fmt.Sprintf("pre-restore-%s-%s.sqlite", time.Now().UTC().Format("20060102-150405"), randomHex(4))
	preRestore := filepath.Join(s.backupDir(), preRestoreName)
	if err := os.MkdirAll(s.backupDir(), 0o700); err != nil {
		return nil, err
	}
	if err := s.snapshotAccounts(preRestore); err != nil {
		return nil, errors.New("无法创建恢复前账号备份")
	}
	_, _ = s.store.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	// Close the live account store and swap in the restored one. The old DB
	// file is kept until the new state has loaded successfully.
	oldDB := s.cfg.DBPath + ".pre-restore"
	_ = os.Remove(oldDB)
	_ = os.Remove(s.cfg.DBPath + "-wal")
	_ = os.Remove(s.cfg.DBPath + "-shm")
	rollback := func(reason string) error {
		_ = s.store.data.Close()
		_ = s.store.db.Close()
		_ = os.Remove(s.cfg.DBPath)
		_ = os.Remove(s.cfg.DBPath + "-wal")
		_ = os.Remove(s.cfg.DBPath + "-shm")
		_ = os.Rename(oldDB, s.cfg.DBPath)
		restored, openErr := openDB(s.cfg.DBPath)
		if openErr == nil {
			s.store = restored
			s.files = NewUserFolders(oldRoot)
			s.blobPool = nil
			s.blobs = nil
			s.activeBackendID = ""
			if initErr := s.initStorageBackends(oldRoot); initErr == nil {
				_ = s.loadUserContent()
			}
		}
		return errors.New(reason)
	}
	if err := s.store.data.Close(); err != nil {
		return nil, err
	}
	if err := s.store.db.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(s.cfg.DBPath, oldDB); err != nil {
		// The DB file was not moved; reopen the current store and leave data intact.
		restored, openErr := openDB(s.cfg.DBPath)
		if openErr == nil {
			s.store = restored
			s.files = NewUserFolders(oldRoot)
			s.blobPool = nil
			s.blobs = nil
			s.activeBackendID = ""
			_ = s.initStorageBackends(oldRoot)
			_ = s.loadUserContent()
		}
		return nil, errors.New("无法切换账号库")
	}
	if err := os.Rename(restoredAccounts, s.cfg.DBPath); err != nil {
		return nil, rollback("无法安装恢复后的账号库")
	}
	os.Remove(s.cfg.DBPath + "-wal")
	os.Remove(s.cfg.DBPath + "-shm")
	newStore, err := openDB(s.cfg.DBPath)
	if err != nil {
		return nil, rollback("无法打开恢复后的账号库")
	}
	s.store = newStore
	s.files = NewUserFolders(finalUsersAbs)
	s.blobPool = nil
	s.blobs = nil
	s.activeBackendID = ""
	if err := s.initStorageBackends(finalUsersAbs); err != nil {
		return nil, rollback("无法初始化恢复后的存储")
	}
	if err := s.loadUserContent(); err != nil {
		return nil, rollback("无法载入恢复后的用户数据")
	}
	newMax := s.store.maxSeq()
	base := oldMaxSeq
	if newMax > base {
		base = newMax
	}
	base++
	_, _ = s.store.data.Exec(`DELETE FROM sqlite_sequence WHERE name='changes'`)
	_, _ = s.store.data.Exec(`INSERT INTO sqlite_sequence(name,seq) VALUES('changes',?)`, base)
	_ = s.store.setSetting("sync_compacted_seq", strconv.FormatInt(base, 10))
	success = true
	_ = os.Remove(oldDB)
	return map[string]any{
		"ok": true, "users": len(manifest.Users), "blobs": len(manifest.Blobs), "bytes": manifest.BlobsSize(),
		"userDir": finalUsersAbs, "preRestore": preRestoreName, "syncBase": base,
	}, nil
}
