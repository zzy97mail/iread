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
}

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
		rows, err := s.store.data.Query(`SELECT id,name,kind,sha256,size,created_at FROM blobs WHERE user_id=? ORDER BY created_at DESC`, u.ID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
			return
		}
		defer rows.Close()
		list := []BlobMeta{}
		for rows.Next() {
			var b BlobMeta
			if err := rows.Scan(&b.ID, &b.Name, &b.Kind, &b.Sha256, &b.Size, &b.CreatedAt); err != nil {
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
	// A retry after a lost response can be an existing file even at full quota.
	limit := s.store.userQuotaBytes(u.ID)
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
	if n > s.store.userQuotaBytes(u.ID)-s.store.userUsedBytes(u.ID) {
		writeErr(w, http.StatusInsufficientStorage, "quota_exceeded", "容量配额不足")
		return
	}
	blobID := "b_" + randomHex(12)
	key := s.storageBlobKey(u.ID, kind, sum)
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
	if _, err := s.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at) VALUES(?,?,?,?,?,?,?)`,
		blobID, u.ID, sum, n, name, kind, now); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "保存失败")
		return
	}
	contentLock := s.userContentLock(u.ID)
	contentLock.Lock()
	persistErr := s.persistUser(u.ID)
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
	_ = s.store.data.QueryRow(`SELECT id,name,kind,sha256,size,created_at FROM blobs WHERE id=?`, id).
		Scan(&b.ID, &b.Name, &b.Kind, &b.Sha256, &b.Size, &b.CreatedAt)
	return b
}

func (s *Server) handleBlobByID(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	rest := strings.TrimPrefix(r.URL.Path, "/api/blobs/")
	id := rest
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		id = rest[:i]
	}
	var meta BlobMeta
	var owner int64
	var name, kind string
	meta.ID = id
	err := s.store.data.QueryRow(`SELECT user_id,sha256,size,name,kind,created_at FROM blobs WHERE id=?`, id).
		Scan(&owner, &meta.Sha256, &meta.Size, &name, &kind, &meta.CreatedAt)
	if err != nil || owner != u.ID {
		writeErr(w, http.StatusNotFound, "not_found", "文件不存在")
		return
	}
	meta.Name, meta.Kind = name, kind
	key := s.storageBlobKey(u.ID, kind, meta.Sha256)
	if r.Method == http.MethodDelete {
		if err := s.blobs.Delete(r.Context(), key); err != nil {
			s.store.audit(&u.ID, u.Username, "blob_delete_failed", err.Error())
		}
		contentLock := s.userContentLock(u.ID)
		contentLock.Lock()
		_, _ = s.store.data.Exec(`DELETE FROM blobs WHERE id=?`, id)
		persistErr := s.persistUser(u.ID)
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
	rc, err := s.blobs.Open(r.Context(), key)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
		return
	}
	defer rc.Close()
	// Buffer to a temp file so http.ServeContent can handle Range requests for any backend.
	tmp, err := os.CreateTemp(filepath.Join(s.files.UserDir(u.ID), "cache"), "serve-*")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取失败")
		return
	}
	defer func() { tmp.Close(); os.Remove(tmp.Name()) }()
	if _, err := io.Copy(tmp, rc); err != nil {
		writeErr(w, http.StatusBadGateway, "storage_error", "读取存储后端失败")
		return
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "读取失败")
		return
	}
	w.Header().Set("Content-Type", contentTypeFor(kind, name))
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, name, time.UnixMilli(meta.CreatedAt), tmp)
}

func (s *Server) handleAdminStorage(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{
			"backend": s.cfg.StorageBackend, "blobMode": s.cfg.DirectMode,
			"presign": s.cfg.PresignEnabled, "localDir": s.cfg.StorageLocalDir,
			"usersRoot": s.files.Root(),
			"webdav":    map[string]any{"url": s.cfg.WebDAVBaseURL, "prefix": s.cfg.WebDAVPrefix, "user": s.cfg.WebDAVUser},
			"s3":        map[string]any{"endpoint": s.cfg.S3Endpoint, "bucket": s.cfg.S3Bucket, "region": s.cfg.S3Region, "useSSL": s.cfg.S3UseSSL},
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
