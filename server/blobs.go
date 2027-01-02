package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type BlobMeta struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Sha256    string `json:"sha256"`
	Size      int64  `json:"size"`
	CreatedAt int64  `json:"createdAt"`
	BackendID string `json:"backendId,omitempty"`
}

const maxFontUploadBytes = 30 << 20

var bookExts = map[string]bool{".epub": true, ".pdf": true, ".txt": true, ".mobi": true, ".azw3": true, ".fb2": true, ".cbz": true, ".fbz": true}
var fontExts = map[string]bool{".ttf": true, ".otf": true, ".woff2": true, ".woff": true}

func allowedUploadKind(kind, name string) bool {
	if kind != "book" && kind != "font" {
		return false
	}
	ext := strings.ToLower(filepath.Ext(name))
	if kind == "book" {
		return bookExts[ext]
	}
	return fontExts[ext]
}

func contentTypeFor(kind, name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if kind == "font" {
		switch ext {
		case ".ttf":
			return "font/ttf"
		case ".otf":
			return "font/otf"
		case ".woff2":
			return "font/woff2"
		default:
			return "font/woff"
		}
	}
	switch ext {
	case ".epub":
		return "application/epub+zip"
	case ".pdf":
		return "application/pdf"
	case ".txt":
		return "text/plain; charset=utf-8"
	case ".mobi", ".azw3":
		return "application/x-mobipocket-ebook"
	case ".fb2":
		return "application/x-fictionbook+xml"
	case ".cbz":
		return "application/vnd.comicbook+zip"
	default:
		return "application/octet-stream"
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func (s *Server) handleBlobs(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	switch r.Method {
	case http.MethodGet:
		rows, err := s.store.data.Query(`SELECT id,name,kind,sha256,size,created_at,backend_id FROM blobs WHERE user_id=? ORDER BY created_at DESC`, u.ID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
			return
		}
		defer rows.Close()
		list := []BlobMeta{}
		for rows.Next() {
			var b BlobMeta
			if err := rows.Scan(&b.ID, &b.Name, &b.Kind, &b.Sha256, &b.Size, &b.CreatedAt, &b.BackendID); err != nil {
				continue
			}
			list = append(list, b)
		}
		writeJSON(w, http.StatusOK, map[string]any{"blobs": list, "used": s.store.userUsedBytes(u.ID), "quota": s.store.userQuotaBytes(u.ID)})
	case http.MethodPost:
		s.handleBlobUpload(w, r)
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleBlobUpload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	if s.storageWritesBlocked() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能上传文件")
		return
	}
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	q := r.URL.Query()
	name := filepath.Base(strings.ReplaceAll(q.Get("name"), "\\", "/"))
	kind := q.Get("kind")
	if kind == "" {
		kind = "book"
	}
	if name == "" || name == "." || name == "/" {
		writeErr(w, http.StatusBadRequest, "bad_request", "缺少文件名")
		return
	}
	if !allowedUploadKind(kind, name) {
		writeErr(w, http.StatusBadRequest, "unsupported_type", "不支持的文件类型")
		return
	}
	if kind == "font" && r.ContentLength > maxFontUploadBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "font_too_large", "字体文件超过 30MB")
		return
	}
	// A retry after a lost response can be an existing file even at full quota.
	quota := s.store.userQuotaBytes(u.ID)
	limit := quota
	if kind == "font" && maxFontUploadBytes < limit {
		limit = maxFontUploadBytes
	}
	if err := s.files.EnsureUser(u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建用户目录")
		return
	}
	tmp, err := os.CreateTemp(filepath.Join(s.files.UserDir(u.ID), "cache"), "upload-*")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建临时文件")
		return
	}
	defer func() { tmp.Close(); os.Remove(tmp.Name()) }()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "upload_failed", "上传中断")
		return
	}
	if n > limit {
		if kind == "font" && n > maxFontUploadBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, "font_too_large", "字体文件超过 30MB")
			return
		}
		writeErr(w, http.StatusInsufficientStorage, "quota_exceeded", "容量配额不足")
		return
	}
	if n == 0 {
		writeErr(w, http.StatusBadRequest, "empty", "空文件")
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	// Serialize quota check and commit for this user's uploads, not body transfers.
	lock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	lock.Lock()
	defer lock.Unlock()
	// dedupe within user
	var existingID string
	if err := s.store.data.QueryRow(`SELECT id FROM blobs WHERE user_id=? AND sha256=?`, u.ID, sum).Scan(&existingID); err == nil {
		writeJSON(w, http.StatusOK, map[string]any{"duplicate": true, "blob": s.blobMeta(existingID)})
		return
	}
	if n > quota-s.store.userUsedBytes(u.ID)-s.store.uploadReservedBytes(u.ID, "") {
		writeErr(w, http.StatusInsufficientStorage, "quota_exceeded", "容量配额不足")
		return
	}
	blobID := "b_" + randomHex(12)
	backendID := s.activeBackendID
	key, err := s.storageBlobKeyFor(backendID, u.ID, kind, sum)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "storage_error", "无法解析存储后端")
		return
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "写入失败")
		return
	}
	if err := s.blobs.Put(r.Context(), key, tmp, n, contentTypeFor(kind, name)); err != nil {
		s.store.audit(&u.ID, u.Username, "blob_put_failed", err.Error())
		writeErr(w, http.StatusBadGateway, "storage_error", "写入存储后端失败: "+err.Error())
		return
	}
	now := time.Now().UnixMilli()
	if _, err := s.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		blobID, u.ID, sum, n, name, kind, now, backendID); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "保存失败")
		return
	}
	contentLock := s.userContentLock(u.ID)
	contentLock.Lock()
	persistErr := s.persistUserBlobs(u.ID, []string{kind})
	contentLock.Unlock()
	if persistErr != nil {
		log.Printf("persist user %d after upload failed: %v", u.ID, persistErr)
		writeErr(w, http.StatusInternalServerError, "io_error", "保存用户数据失败")
		return
	}
	s.store.audit(&u.ID, u.Username, "upload", fmt.Sprintf("%s %s %d", kind, name, n))
	writeJSON(w, http.StatusCreated, map[string]any{"blob": s.blobMeta(blobID)})
}

func (s *Server) blobMeta(id string) BlobMeta {
	var b BlobMeta
	_ = s.store.data.QueryRow(`SELECT id,name,kind,sha256,size,created_at,backend_id FROM blobs WHERE id=?`, id).
		Scan(&b.ID, &b.Name, &b.Kind, &b.Sha256, &b.Size, &b.CreatedAt, &b.BackendID)
	return b
}

func (s *Server) handleBlobByID(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	rest := strings.TrimPrefix(r.URL.Path, "/api/blobs/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	var meta BlobMeta
	var owner int64
	var name, kind string
	meta.ID = id
	err := s.store.data.QueryRow(`SELECT user_id,sha256,size,name,kind,created_at,backend_id FROM blobs WHERE id=?`, id).
		Scan(&owner, &meta.Sha256, &meta.Size, &name, &kind, &meta.CreatedAt, &meta.BackendID)
	if err != nil || owner != u.ID {
		writeErr(w, http.StatusNotFound, "not_found", "文件不存在")
		return
	}
	meta.Name, meta.Kind = name, kind
	key, keyErr := s.storageBlobKeyFor(meta.BackendID, u.ID, kind, meta.Sha256)
	if keyErr != nil {
		writeErr(w, http.StatusInternalServerError, "storage_error", "无法解析存储后端")
		return
	}
	blobBackend, backendErr := s.blobBackendFor(meta.BackendID)
	if backendErr != nil {
		writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
		return
	}
	if action == "download-ticket" {
		s.handleBlobDownloadTicket(w, r, u, meta, kind, key, blobBackend)
		return
	}
	if action != "" {
		writeErr(w, http.StatusNotFound, "not_found", "接口不存在")
		return
	}
	if r.Method == http.MethodDelete {
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能删除文件")
			return
		}
		contentLock := s.userContentLock(u.ID)
		contentLock.Lock()
		if err := blobBackend.Delete(r.Context(), key); err != nil {
			s.store.audit(&u.ID, u.Username, "blob_delete_failed", err.Error())
		}
		s.removeCachedBlob(meta.BackendID, u.ID, kind, meta.Sha256)
		_, _ = s.store.data.Exec(`DELETE FROM blobs WHERE id=?`, id)
		persistErr := s.persistUserBlobs(u.ID, []string{meta.Kind})
		contentLock.Unlock()
		if persistErr != nil {
			log.Printf("persist user %d after blob delete failed: %v", u.ID, persistErr)
			writeErr(w, http.StatusInternalServerError, "io_error", "保存用户数据失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w)
		return
	}
	_, rangeCapable := blobBackend.(rangeBackend)
	s.setBlobReadHeaders(w, meta, kind, name, rangeCapable)
	if r.Header.Get("Range") != "" {
		s.readMetrics.RangeRequests.Add(1)
	}
	if r.Method == http.MethodHead {
		s.readMetrics.HeadRequests.Add(1)
		w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
		w.WriteHeader(http.StatusOK)
		return
	}
	if local, ok := blobBackend.(*localBackend); ok {
		if rangeHeader := r.Header.Get("Range"); rangeHeader != "" {
			if requested, parseErr := parseSingleRange(rangeHeader, meta.Size); parseErr == nil {
				s.readMetrics.RangeDirectRequests.Add(1)
				s.readMetrics.RangeDirectBytes.Add(requested.end - requested.start + 1)
			}
		}
		f, err := os.Open(filepath.Join(local.dir, filepath.FromSlash(key)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
			return
		}
		defer f.Close()
		http.ServeContent(w, r, name, time.UnixMilli(meta.CreatedAt), f)
		return
	}
	rangeHeader := r.Header.Get("Range")
	if rangeHeader != "" && ifRangeMatches(r.Header.Get("If-Range"), meta.Sha256) {
		if cachePath, ok := s.cachedBlobIfPresent(meta.BackendID, u.ID, kind, meta.Sha256, meta.Size); ok {
			s.readMetrics.CacheHits.Add(1)
			f, openErr := os.Open(cachePath)
			if openErr != nil {
				writeErr(w, http.StatusInternalServerError, "io_error", "读取缓存失败")
				return
			}
			defer f.Close()
			http.ServeContent(w, r, name, time.UnixMilli(meta.CreatedAt), f)
			return
		}
		requested, parseErr := parseSingleRange(rangeHeader, meta.Size)
		switch parseErr {
		case nil:
			if backend, ok := blobBackend.(rangeBackend); ok {
				if s.serveRemoteRange(w, r, backend, key, meta, requested) {
					return
				}
				s.readMetrics.RangeFallback.Add(1)
			} else {
				s.readMetrics.RangeFallbackUnsup.Add(1)
				s.readMetrics.RangeFallback.Add(1)
			}
		case errMultiRange:
			s.readMetrics.RangeFallbackMulti.Add(1)
			s.readMetrics.RangeFallback.Add(1)
		default:
			writeRangeNotSatisfiable(w, meta.Size)
			return
		}
	}
	cachePath, cleanup, err := s.cachedBlobFile(r.Context(), blobBackend, meta.BackendID, u.ID, kind, name, meta.Sha256, meta.Size, key)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
		return
	}
	defer cleanup()
	f, err := os.Open(cachePath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取缓存失败")
		return
	}
	defer f.Close()
	http.ServeContent(w, r, name, time.UnixMilli(meta.CreatedAt), f)
}

func (s *Server) handleAdminStorage(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		row, err := s.store.storageBackendRow(s.activeBackendID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "读取存储配置失败")
			return
		}
		cfg := StorageBackendConfig{}
		if row != nil {
			cfg, err = decryptStorageConfig(s.configKey, row.ConfigEnc)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "config_error", "读取存储配置失败")
				return
			}
		}
		kind := s.cfg.StorageBackend
		if row != nil {
			kind = row.Kind
		}
		cacheBytes, cacheFiles := s.cacheSize()
		uploadCount, uploadReserved, uploadTempBytes := s.uploadStorageStats(0)
		var quotaTotal, logicalUsed, userFilesBytes, backupBytes int64
		_ = s.store.db.QueryRow(`SELECT COALESCE(SUM(quota_bytes),0) FROM users`).Scan(&quotaTotal)
		_ = s.store.data.QueryRow(`SELECT COALESCE(SUM(size),0) FROM blobs`).Scan(&logicalUsed)
		userRows, userErr := s.store.db.Query(`SELECT id FROM users`)
		if userErr == nil {
			ids := []int64{}
			for userRows.Next() {
				var id int64
				if userRows.Scan(&id) == nil {
					ids = append(ids, id)
				}
			}
			userRows.Close()
			for _, id := range ids {
				userFilesBytes += s.files.Size(id)
			}
		}
		if backups, err := s.backupFiles(); err == nil {
			for _, backup := range backups {
				backupBytes += backup.Size
			}
		}
		blobMode, presign := s.cfg.DirectMode, s.cfg.PresignEnabled
		if row != nil {
			blobMode = normalizeAccessMode(row.AccessMode)
			presign = row.PresignEnabled
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"backend": kind, "activeId": s.activeBackendID, "blobMode": blobMode,
			"presign": presign, "localDir": s.cfg.StorageLocalDir,
			"usersRoot":  s.files.Root(),
			"cacheBytes": cacheBytes, "cacheFiles": cacheFiles, "cacheLimitBytes": s.cfg.BlobCacheBytes,
			"quotaTotal": quotaTotal, "logicalUsed": logicalUsed, "userFilesBytes": userFilesBytes, "backupBytes": backupBytes,
			"uploadCount": uploadCount, "uploadReservedBytes": uploadReserved, "uploadTempBytes": uploadTempBytes,
			"readMetrics": s.readMetrics.snapshot(),
			"webdav":      map[string]any{"url": cfg.WebDAVURL, "prefix": cfg.WebDAVPrefix, "user": cfg.WebDAVUser},
			"s3":          map[string]any{"endpoint": cfg.S3Endpoint, "bucket": cfg.S3Bucket, "region": cfg.S3Region, "useSSL": cfg.S3UseSSL},
		})
		return
	}
	s.handleAdminStorageChange(w, r)
}

func (s *Server) handleAdminStorageTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	err := s.blobs.Health(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"ok": err == nil, "error": errString(err)})
}
