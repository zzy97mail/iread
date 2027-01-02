package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	uploadChunkSize          = int64(4 << 20)
	uploadSessionTTL         = 24 * time.Hour
	maxOpenUploadsPerUser    = 5
	maxBookUploadBytes       = int64(2) << 30
	uploadSessionStatusOpen  = "open"
	uploadSessionStatusWork  = "completing"
	uploadSessionStatusDone  = "completed"
	uploadSessionStatusAbort = "aborted"
	uploadSessionStatusExp   = "expired"
)

var uploadSHA256Pattern = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

type UploadSession struct {
	ID              string `json:"uploadId"`
	UserID          int64  `json:"-"`
	Kind            string `json:"kind"`
	Name            string `json:"name"`
	Size            int64  `json:"size"`
	SHA256          string `json:"sha256"`
	Received        int64  `json:"received"`
	ChunkSize       int64  `json:"chunkSize"`
	BackendID       string `json:"backendId,omitempty"`
	TempPath        string `json:"-"`
	Status          string `json:"status"`
	ReservedBytes   int64  `json:"reservedBytes,omitempty"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
	ExpiresAt       int64  `json:"expiresAt"`
	LastError       string `json:"lastError,omitempty"`
	CompletedBlobID string `json:"completedBlobId,omitempty"`
}

type uploadCreateRequest struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	ChunkSize int64  `json:"chunkSize,omitempty"`
}

type multipartBackend interface {
	PutMultipart(ctx context.Context, key string, file *os.File, size int64, contentType string) error
}

func (s *Server) uploadTempRoot() string {
	return filepath.Join(s.cfg.DataDir, "uploads")
}

func (s *Server) uploadSessionPath(uid int64, id string) string {
	return filepath.Join(s.uploadTempRoot(), fmt.Sprintf("%d", uid), id+".part")
}

func (s *Server) maintenanceLoop() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		s.cleanupUploadSessions()
		s.cleanupStaleCacheTemp(time.Hour)
		if s.cfg.BlobCacheBytes > 0 {
			_, _ = s.pruneBlobCache(s.cfg.BlobCacheBytes)
		}
		if !s.storageWritesBlocked() && !s.restoreActive.Load() {
			s.cleanupBackupTemp()
		}
	}
}

func (s *Server) cleanupStaleCacheTemp(maxAge time.Duration) {
	cutoff := time.Now().Add(-maxAge)
	removeOld := func(root string) {
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return nil
			}
			if info, infoErr := entry.Info(); infoErr == nil && info.ModTime().Before(cutoff) {
				_ = os.Remove(path)
			}
			return nil
		})
	}
	removeOld(s.blobCacheTemp())
	rows, err := s.store.db.Query(`SELECT id FROM users`)
	if err != nil {
		return
	}
	ids := []int64{}
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		removeOld(filepath.Join(s.files.UserDir(id), "cache"))
	}
}

func (s *Server) cleanupUploadSessions() {
	root := s.uploadTempRoot()
	now := time.Now().UnixMilli()
	rows, err := s.store.db.Query(`SELECT id,user_id,temp_path,status,expires_at FROM upload_sessions`)
	if err != nil {
		log.Printf("upload session cleanup query failed: %v", err)
		return
	}
	type row struct {
		id, temp, status string
		uid, expires     int64
	}
	all := []row{}
	for rows.Next() {
		var item row
		if rows.Scan(&item.id, &item.uid, &item.temp, &item.status, &item.expires) == nil {
			all = append(all, item)
		}
	}
	rows.Close()
	kept := map[string]bool{}
	for _, item := range all {
		if item.status == uploadSessionStatusOpen || item.status == uploadSessionStatusWork {
			if item.expires > now {
				kept[item.temp] = true
				continue
			}
			_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,reserved_bytes=0,updated_at=?,last_error=? WHERE id=?`,
				uploadSessionStatusExp, now, "上传会话已过期", item.id)
		}
		if item.temp != "" {
			_ = os.Remove(item.temp)
		}
	}
	// Remove files that no open session references. A temp file is never
	// authoritative for a submitted blob; it is safe to discard orphans.
	_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		if !kept[path] {
			if info, statErr := entry.Info(); statErr == nil && info.ModTime().Before(time.Now().Add(-time.Hour)) {
				_ = os.Remove(path)
			}
		}
		return nil
	})
}

func (s *Store) uploadSession(id string) (*UploadSession, error) {
	var u UploadSession
	err := s.db.QueryRow(`SELECT id,user_id,kind,name,size,sha256,received,chunk_size,backend_id,temp_path,status,reserved_bytes,created_at,updated_at,expires_at,last_error,completed_blob_id
		FROM upload_sessions WHERE id=?`, id).
		Scan(&u.ID, &u.UserID, &u.Kind, &u.Name, &u.Size, &u.SHA256, &u.Received, &u.ChunkSize, &u.BackendID, &u.TempPath, &u.Status, &u.ReservedBytes, &u.CreatedAt, &u.UpdatedAt, &u.ExpiresAt, &u.LastError, &u.CompletedBlobID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &u, err
}

func (s *Store) uploadSessionForResume(uid int64, kind, sha string, size int64) (*UploadSession, error) {
	var u UploadSession
	err := s.db.QueryRow(`SELECT id,user_id,kind,name,size,sha256,received,chunk_size,backend_id,temp_path,status,reserved_bytes,created_at,updated_at,expires_at,last_error,completed_blob_id
		FROM upload_sessions WHERE user_id=? AND kind=? AND sha256=? AND size=? AND status=? AND expires_at>?
		ORDER BY created_at DESC LIMIT 1`, uid, kind, sha, size, uploadSessionStatusOpen, time.Now().UnixMilli()).
		Scan(&u.ID, &u.UserID, &u.Kind, &u.Name, &u.Size, &u.SHA256, &u.Received, &u.ChunkSize, &u.BackendID, &u.TempPath, &u.Status, &u.ReservedBytes, &u.CreatedAt, &u.UpdatedAt, &u.ExpiresAt, &u.LastError, &u.CompletedBlobID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &u, err
}

func (s *Store) uploadSessionOpenCount(uid int64) (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM upload_sessions WHERE user_id=? AND status=? AND expires_at>?`, uid, uploadSessionStatusOpen, time.Now().UnixMilli()).Scan(&n)
	return n, err
}

func (s *Store) uploadReservedBytes(uid int64, excludeID string) int64 {
	var reserved sql.NullInt64
	_ = s.db.QueryRow(`SELECT SUM(reserved_bytes) FROM upload_sessions WHERE user_id=? AND status IN (?,?) AND expires_at>? AND id<>?`,
		uid, uploadSessionStatusOpen, uploadSessionStatusWork, time.Now().UnixMilli(), excludeID).Scan(&reserved)
	return reserved.Int64
}

func (s *Server) reconcileUploadSession(u *UploadSession) error {
	if u.TempPath == "" {
		u.TempPath = s.uploadSessionPath(u.UserID, u.ID)
	}
	info, err := os.Stat(u.TempPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,reserved_bytes=0,updated_at=?,last_error=? WHERE id=?`,
				uploadSessionStatusExp, time.Now().UnixMilli(), "临时文件缺失", u.ID)
			u.Status = uploadSessionStatusExp
			u.ReservedBytes = 0
			return nil
		}
		return err
	}
	if info.Size() < u.Received {
		u.Received = info.Size()
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET received=?,updated_at=? WHERE id=?`, u.Received, time.Now().UnixMilli(), u.ID)
	} else if info.Size() > u.Received {
		// Bytes beyond the committed offset were not acknowledged. Truncate
		// them so a retry always resumes from a known-good boundary.
		if truncateErr := os.Truncate(u.TempPath, u.Received); truncateErr != nil {
			return truncateErr
		}
	}
	return nil
}

func (s *Server) expireUploadSession(u *UploadSession) {
	_ = os.Remove(u.TempPath)
	_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,reserved_bytes=0,updated_at=?,last_error=? WHERE id=?`,
		uploadSessionStatusExp, time.Now().UnixMilli(), "上传会话已过期", u.ID)
	u.Status = uploadSessionStatusExp
	u.ReservedBytes = 0
}

func (s *Server) uploadStorageStats(uid int64) (count int, reserved, tempBytes int64) {
	query := `SELECT COUNT(*), COALESCE(SUM(reserved_bytes),0) FROM upload_sessions WHERE status IN (?,?) AND expires_at>?`
	args := []any{uploadSessionStatusOpen, uploadSessionStatusWork, time.Now().UnixMilli()}
	if uid > 0 {
		query += ` AND user_id=?`
		args = append(args, uid)
	}
	_ = s.store.db.QueryRow(query, args...).Scan(&count, &reserved)
	root := s.uploadTempRoot()
	if uid > 0 {
		_, tempBytes, _ = dirStats(filepath.Join(root, fmt.Sprintf("%d", uid)))
	} else {
		_, tempBytes, _ = dirStats(root)
	}
	return count, reserved, tempBytes
}

func (s *Server) handleUploads(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	switch r.Method {
	case http.MethodGet:
		s.handleUploadList(w, r, u)
	case http.MethodPost:
		s.handleUploadCreate(w, r, u)
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleUploadList(w http.ResponseWriter, r *http.Request, u *UserRow) {
	rows, err := s.store.db.Query(`SELECT id,user_id,kind,name,size,sha256,received,chunk_size,backend_id,temp_path,status,reserved_bytes,created_at,updated_at,expires_at,last_error,completed_blob_id
		FROM upload_sessions WHERE user_id=? AND status IN (?,?) AND expires_at>? ORDER BY created_at DESC`,
		u.ID, uploadSessionStatusOpen, uploadSessionStatusWork, time.Now().UnixMilli())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	}
	defer rows.Close()
	out := []UploadSession{}
	for rows.Next() {
		var item UploadSession
		if err := rows.Scan(&item.ID, &item.UserID, &item.Kind, &item.Name, &item.Size, &item.SHA256, &item.Received, &item.ChunkSize, &item.BackendID, &item.TempPath, &item.Status, &item.ReservedBytes, &item.CreatedAt, &item.UpdatedAt, &item.ExpiresAt, &item.LastError, &item.CompletedBlobID); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
			return
		}
		out = append(out, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{"uploads": out, "reservedBytes": s.store.uploadReservedBytes(u.ID, "")})
}

func (s *Server) handleUploadCreate(w http.ResponseWriter, r *http.Request, u *UserRow) {
	var req uploadCreateRequest
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "上传参数无效")
		return
	}
	req.Kind = strings.TrimSpace(req.Kind)
	if req.Kind == "" {
		req.Kind = "book"
	}
	req.Name = filepath.Base(strings.ReplaceAll(req.Name, "\\", "/"))
	if req.Name == "" || req.Name == "." || req.Name == "/" || !allowedUploadKind(req.Kind, req.Name) {
		writeErr(w, http.StatusBadRequest, "unsupported_type", "不支持的文件类型")
		return
	}
	if req.Size <= 0 || req.Size > maxBookUploadBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "too_large", "文件大小超出限制")
		return
	}
	if req.Kind == "font" && req.Size > maxFontUploadBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "font_too_large", "字体文件超过 30MB")
		return
	}
	if !uploadSHA256Pattern.MatchString(req.SHA256) {
		writeErr(w, http.StatusBadRequest, "bad_request", "需要有效的 sha256")
		return
	}
	req.SHA256 = strings.ToLower(req.SHA256)
	chunkSize := uploadChunkSize
	if req.ChunkSize >= 1<<20 && req.ChunkSize <= 16<<20 {
		chunkSize = req.ChunkSize
	}
	if s.storageWritesBlocked() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能上传文件")
		return
	}
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	lock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	lock.Lock()
	defer lock.Unlock()

	var existingID string
	if err := s.store.data.QueryRow(`SELECT id FROM blobs WHERE user_id=? AND sha256=?`, u.ID, req.SHA256).Scan(&existingID); err == nil {
		writeJSON(w, http.StatusOK, map[string]any{"duplicate": true, "blob": s.blobMeta(existingID)})
		return
	}
	if resumed, err := s.store.uploadSessionForResume(u.ID, req.Kind, req.SHA256, req.Size); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	} else if resumed != nil {
		if err := s.reconcileUploadSession(resumed); err != nil {
			writeErr(w, http.StatusInternalServerError, "io_error", "读取续传临时文件失败")
			return
		}
		if resumed.Status == uploadSessionStatusOpen {
			writeJSON(w, http.StatusOK, map[string]any{"uploadId": resumed.ID, "received": resumed.Received, "chunkSize": resumed.ChunkSize, "expiresAt": resumed.ExpiresAt, "resumed": true})
			return
		}
	}
	quota := s.store.userQuotaBytes(u.ID)
	reserved := s.store.uploadReservedBytes(u.ID, "")
	used := s.store.userUsedBytes(u.ID)
	if req.Size > quota-used-reserved {
		writeErr(w, http.StatusInsufficientStorage, "quota_exceeded", "容量配额不足")
		return
	}
	openCount, _ := s.store.uploadSessionOpenCount(u.ID)
	if openCount >= maxOpenUploadsPerUser {
		writeErr(w, http.StatusTooManyRequests, "too_many_uploads", "同时进行中的上传会话过多，请先完成或取消旧上传")
		return
	}
	id := "up_" + randomHex(12)
	tempPath := s.uploadSessionPath(u.ID, id)
	if err := os.MkdirAll(filepath.Dir(tempPath), 0o700); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建上传目录")
		return
	}
	f, err := os.OpenFile(tempPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建上传临时文件")
		return
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tempPath)
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建上传临时文件")
		return
	}
	now := time.Now().UnixMilli()
	session := &UploadSession{ID: id, UserID: u.ID, Kind: req.Kind, Name: req.Name, Size: req.Size, SHA256: req.SHA256, ChunkSize: chunkSize, BackendID: s.activeBackendID, TempPath: tempPath, Status: uploadSessionStatusOpen, ReservedBytes: req.Size, CreatedAt: now, UpdatedAt: now, ExpiresAt: now + uploadSessionTTL.Milliseconds()}
	_, err = s.store.db.Exec(`INSERT INTO upload_sessions(id,user_id,kind,name,size,sha256,received,chunk_size,backend_id,temp_path,status,reserved_bytes,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		session.ID, session.UserID, session.Kind, session.Name, session.Size, session.SHA256, 0, session.ChunkSize, session.BackendID, session.TempPath, session.Status, session.ReservedBytes, session.CreatedAt, session.UpdatedAt, session.ExpiresAt)
	if err != nil {
		_ = os.Remove(tempPath)
		writeErr(w, http.StatusInternalServerError, "db_error", "无法创建上传会话")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"uploadId": id, "received": int64(0), "chunkSize": chunkSize, "expiresAt": session.ExpiresAt})
}

func (s *Server) handleUploadByID(w http.ResponseWriter, r *http.Request, u *UserRow) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/uploads/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	if id == "" {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if action == "complete" {
		if r.Method != http.MethodPost {
			methodNotAllowed(w)
			return
		}
		s.handleUploadComplete(w, r, u, id)
		return
	}
	if action != "" {
		writeErr(w, http.StatusNotFound, "not_found", "上传接口不存在")
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.handleUploadGet(w, r, u, id)
	case http.MethodPut:
		s.handleUploadChunk(w, r, u, id)
	case http.MethodDelete:
		s.handleUploadCancel(w, r, u, id)
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) ownedUploadSession(u *UserRow, id string) (*UploadSession, error) {
	session, err := s.store.uploadSession(id)
	if err != nil {
		return nil, err
	}
	if session == nil || session.UserID != u.ID {
		return nil, nil
	}
	return session, nil
}

func (s *Server) handleUploadGet(w http.ResponseWriter, r *http.Request, u *UserRow, id string) {
	session, err := s.ownedUploadSession(u, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	}
	if session == nil {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if session.Status == uploadSessionStatusOpen && time.Now().UnixMilli() > session.ExpiresAt {
		s.expireUploadSession(session)
		writeErr(w, http.StatusGone, "upload_expired", "上传会话已过期")
		return
	}
	if session.Status == uploadSessionStatusOpen {
		if err := s.reconcileUploadSession(session); err != nil {
			writeErr(w, http.StatusInternalServerError, "io_error", "读取上传临时文件失败")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"upload": session})
}

func (s *Server) handleUploadChunk(w http.ResponseWriter, r *http.Request, u *UserRow, id string) {
	if s.storageWritesBlocked() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能上传文件")
		return
	}
	session, err := s.ownedUploadSession(u, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	}
	if session == nil {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if session.Status == uploadSessionStatusOpen && time.Now().UnixMilli() > session.ExpiresAt {
		s.expireUploadSession(session)
		writeErr(w, http.StatusGone, "upload_expired", "上传会话已过期")
		return
	}
	if session.Status != uploadSessionStatusOpen {
		writeErr(w, http.StatusConflict, "upload_not_open", "上传会话当前不能追加数据")
		return
	}
	offset, parseErr := parseInt64Query(r, "offset")
	if parseErr != nil {
		writeErr(w, http.StatusBadRequest, "bad_offset", "上传偏移无效")
		return
	}
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	lock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	lock.Lock()
	defer lock.Unlock()
	session, err = s.ownedUploadSession(u, id)
	if err != nil || session == nil {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if session.Status != uploadSessionStatusOpen {
		writeErr(w, http.StatusConflict, "upload_not_open", "上传会话当前不能追加数据")
		return
	}
	if session.Received, err = s.reconcileReceived(session); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取上传临时文件失败")
		return
	}
	if offset != session.Received {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "offset_mismatch", "message": "上传偏移与服务端不一致", "received": session.Received})
		return
	}
	limit := session.ChunkSize
	if session.Size-session.Received < limit {
		limit = session.Size - session.Received
	}
	if limit <= 0 {
		writeErr(w, http.StatusConflict, "upload_complete", "文件已接收完毕，请完成上传")
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "upload_failed", "读取上传数据失败")
		return
	}
	if int64(len(data)) == 0 {
		writeErr(w, http.StatusBadRequest, "empty_chunk", "上传数据为空")
		return
	}
	if int64(len(data)) > limit {
		writeErr(w, http.StatusRequestEntityTooLarge, "chunk_too_large", "上传分块超过限制")
		return
	}
	f, err := os.OpenFile(session.TempPath, os.O_RDWR, 0o600)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "打开上传临时文件失败")
		return
	}
	_, err = f.WriteAt(data, offset)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "写入上传临时文件失败")
		return
	}
	next := session.Received + int64(len(data))
	updated := time.Now().UnixMilli()
	if _, err := s.store.db.Exec(`UPDATE upload_sessions SET received=?,updated_at=?,last_error='' WHERE id=?`, next, updated, session.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "保存上传进度失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"uploadId": session.ID, "received": next, "chunkSize": session.ChunkSize})
}

func (s *Server) reconcileReceived(session *UploadSession) (int64, error) {
	if session.TempPath == "" {
		session.TempPath = s.uploadSessionPath(session.UserID, session.ID)
	}
	info, err := os.Stat(session.TempPath)
	if err != nil {
		return 0, err
	}
	received := session.Received
	if info.Size() < received {
		received = info.Size()
	} else if info.Size() > received {
		if err := os.Truncate(session.TempPath, received); err != nil {
			return 0, err
		}
	}
	if received != session.Received {
		session.Received = received
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET received=?,updated_at=? WHERE id=?`, received, time.Now().UnixMilli(), session.ID)
	}
	return received, nil
}

func (s *Server) handleUploadCancel(w http.ResponseWriter, r *http.Request, u *UserRow, id string) {
	lock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	lock.Lock()
	defer lock.Unlock()
	session, err := s.ownedUploadSession(u, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	}
	if session == nil {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if session.Status == uploadSessionStatusDone && session.CompletedBlobID != "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "completed": true, "blob": s.blobMeta(session.CompletedBlobID)})
		return
	}
	if session.TempPath != "" {
		_ = os.Remove(session.TempPath)
	}
	_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,reserved_bytes=0,updated_at=?,last_error=? WHERE id=?`,
		uploadSessionStatusAbort, time.Now().UnixMilli(), "客户端取消上传", session.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUploadComplete(w http.ResponseWriter, r *http.Request, u *UserRow, id string) {
	if s.storageWritesBlocked() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能完成上传")
		return
	}
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	lock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	lock.Lock()
	defer lock.Unlock()
	session, err := s.ownedUploadSession(u, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取上传会话失败")
		return
	}
	if session == nil {
		writeErr(w, http.StatusNotFound, "not_found", "上传会话不存在")
		return
	}
	if session.Status == uploadSessionStatusDone && session.CompletedBlobID != "" {
		writeJSON(w, http.StatusOK, map[string]any{"blob": s.blobMeta(session.CompletedBlobID)})
		return
	}
	if session.Status == uploadSessionStatusOpen && time.Now().UnixMilli() > session.ExpiresAt {
		s.expireUploadSession(session)
		writeErr(w, http.StatusGone, "upload_expired", "上传会话已过期")
		return
	}
	if session.Status != uploadSessionStatusOpen && session.Status != uploadSessionStatusWork {
		writeErr(w, http.StatusGone, "upload_gone", "上传会话已结束")
		return
	}
	received, err := s.reconcileReceived(session)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取上传临时文件失败")
		return
	}
	if received != session.Size {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "incomplete_upload", "message": "上传尚未完成", "received": received, "size": session.Size})
		return
	}
	f, err := os.Open(session.TempPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "打开上传临时文件失败")
		return
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取上传临时文件失败")
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(sum, session.SHA256) {
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET last_error=?,updated_at=? WHERE id=?`, "SHA-256 校验失败", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusUnprocessableEntity, "checksum_mismatch", "文件 SHA-256 校验失败")
		return
	}
	var existingID string
	if err := s.store.data.QueryRow(`SELECT id FROM blobs WHERE user_id=? AND sha256=?`, u.ID, sum).Scan(&existingID); err == nil {
		s.finishUploadSession(session, existingID)
		writeJSON(w, http.StatusOK, map[string]any{"duplicate": true, "blob": s.blobMeta(existingID)})
		return
	}
	if _, err := s.store.db.Exec(`UPDATE upload_sessions SET status=?,updated_at=? WHERE id=?`, uploadSessionStatusWork, time.Now().UnixMilli(), session.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "更新上传会话失败")
		return
	}
	backend, err := s.blobBackendFor(session.BackendID)
	if err != nil {
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, "读取存储后端失败", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
		return
	}
	key, err := s.storageBlobKeyFor(session.BackendID, u.ID, session.Kind, sum)
	if err != nil {
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, "解析存储键失败", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusInternalServerError, "storage_error", "解析存储键失败")
		return
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取上传临时文件失败")
		return
	}
	if mp, ok := backend.(multipartBackend); ok && session.Size >= uploadChunkSize*2 {
		err = mp.PutMultipart(r.Context(), key, f, session.Size, contentTypeFor(session.Kind, session.Name))
	} else {
		err = backend.Put(r.Context(), key, f, session.Size, contentTypeFor(session.Kind, session.Name))
	}
	if err != nil {
		s.store.audit(&u.ID, u.Username, "upload_complete_failed", err.Error())
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, err.Error(), time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusBadGateway, "storage_error", "写入存储后端失败: "+err.Error())
		return
	}
	quota := s.store.userQuotaBytes(u.ID)
	used := s.store.userUsedBytes(u.ID)
	otherReserved := s.store.uploadReservedBytes(u.ID, session.ID)
	if session.Size > quota-used-otherReserved {
		_ = backend.Delete(r.Context(), key)
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, "容量配额不足", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusInsufficientStorage, "quota_exceeded", "容量配额不足")
		return
	}
	blobID := "b_" + randomHex(12)
	now := time.Now().UnixMilli()
	if _, err := s.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		blobID, u.ID, sum, session.Size, session.Name, session.Kind, now, session.BackendID); err != nil {
		_ = backend.Delete(r.Context(), key)
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, "保存文件元数据失败", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusInternalServerError, "db_error", "保存文件失败")
		return
	}
	contentLock := s.userContentLock(u.ID)
	contentLock.Lock()
	persistErr := s.persistUserBlobs(u.ID, []string{session.Kind})
	contentLock.Unlock()
	if persistErr != nil {
		_, _ = s.store.data.Exec(`DELETE FROM blobs WHERE id=?`, blobID)
		_ = backend.Delete(r.Context(), key)
		_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,last_error=?,updated_at=? WHERE id=?`, uploadSessionStatusOpen, "保存用户数据失败", time.Now().UnixMilli(), session.ID)
		writeErr(w, http.StatusInternalServerError, "io_error", "保存用户数据失败")
		return
	}
	s.finishUploadSession(session, blobID)
	s.store.audit(&u.ID, u.Username, "upload", fmt.Sprintf("%s %s %d", session.Kind, session.Name, session.Size))
	writeJSON(w, http.StatusCreated, map[string]any{"blob": s.blobMeta(blobID)})
}

func (s *Server) finishUploadSession(session *UploadSession, blobID string) {
	if session.TempPath != "" {
		_ = os.Remove(session.TempPath)
	}
	_, _ = s.store.db.Exec(`UPDATE upload_sessions SET status=?,completed_blob_id=?,reserved_bytes=0,updated_at=?,last_error='' WHERE id=?`,
		uploadSessionStatusDone, blobID, time.Now().UnixMilli(), session.ID)
	session.Status = uploadSessionStatusDone
	session.CompletedBlobID = blobID
	session.ReservedBytes = 0
}

func parseInt64Query(r *http.Request, key string) (int64, error) {
	raw := r.URL.Query().Get(key)
	if raw == "" {
		return 0, errors.New("missing")
	}
	var value int64
	_, err := fmt.Sscan(raw, &value)
	if err != nil || value < 0 {
		return 0, errors.New("invalid")
	}
	return value, nil
}
