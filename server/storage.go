package main

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func (s *Server) handleMyStorage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	u := userFrom(r)
	backendKind := s.cfg.StorageBackend
	backendName := backendKind
	if row, err := s.store.storageBackendRow(s.activeBackendID); err == nil && row != nil {
		backendKind = row.Kind
		backendName = row.Name
	}
	uploadCount, uploadReserved, uploadTempBytes := s.uploadStorageStats(u.ID)
	blobUsage := map[string]int64{"book": 0, "font": 0}
	rows, err := s.store.data.Query(`SELECT kind, COALESCE(SUM(size),0) FROM blobs WHERE user_id=? GROUP BY kind`, u.ID)
	if err == nil {
		for rows.Next() {
			var kind string
			var size int64
			if rows.Scan(&kind, &size) == nil {
				if kind == "book" || kind == "font" {
					blobUsage[kind] = size
				}
			}
		}
		rows.Close()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"layout":          userFolderNames(),
		"size":            s.files.Size(u.ID),
		"folders":         s.files.FolderSizes(u.ID),
		"blobUsage":       blobUsage,
		"usedBytes":       s.store.userUsedBytes(u.ID),
		"quotaBytes":      s.store.userQuotaBytes(u.ID),
		"cacheBytes":      s.cacheSizeForUser(u.ID),
		"cacheLimitBytes": s.cfg.BlobCacheBytes,
		"uploadCount":     uploadCount, "uploadReservedBytes": uploadReserved, "uploadTempBytes": uploadTempBytes,
		"backend": backendKind, "backendName": backendName,
		"busy": s.storageWritesBlocked(),
	})
}

func (s *Server) handleMyStorageCleanup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.storageWritesBlocked() || s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务或数据恢复进行中，暂时不能清理缓存")
		return
	}
	u := userFrom(r)
	cleared, err := s.clearUserBlobCache(u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "清理缓存失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "clearedBytes": cleared})
}

func (s *Server) handleAdminStorageCacheCleanup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.storageWritesBlocked() || s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务或数据恢复进行中，暂时不能清理缓存")
		return
	}
	cleared, err := s.clearBlobCache()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "清理缓存失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "clearedBytes": cleared})
}

func (s *Server) handleAdminStorageChange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPatch && r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.storageWritesBlocked() || s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务或数据恢复进行中，暂时不能迁移数据目录")
		return
	}
	var req struct {
		UsersRoot string `json:"usersRoot"`
	}
	if err := decodeJSON(r, &req); err != nil || strings.TrimSpace(req.UsersRoot) == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "请填写用户数据目录")
		return
	}
	oldRoot := s.files.Root()
	newRoot := filepath.Clean(strings.TrimSpace(req.UsersRoot))
	if newRoot == filepath.Clean(oldRoot) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "usersRoot": newRoot, "unchanged": true})
		return
	}
	if err := validateMoveRootTarget(oldRoot, newRoot); err != nil {
		message := err.Error()
		code := http.StatusBadRequest
		if message == "目标目录非空，请选择空目录或新建目录" {
			code = http.StatusConflict
		}
		if message == "unchanged" {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "usersRoot": newRoot, "unchanged": true})
			return
		}
		writeErr(w, code, "bad_request", message)
		return
	}
	job, err := s.startMoveRootJob(newRoot)
	if err != nil {
		writeErr(w, http.StatusConflict, "storage_job", err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "job": job})
}

func copyDir(from, to string) error {
	if _, err := os.Stat(from); os.IsNotExist(err) {
		return nil
	}
	entries, err := os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		src := filepath.Join(from, entry.Name())
		dst := filepath.Join(to, entry.Name())
		if entry.IsDir() {
			if err := os.MkdirAll(dst, 0o755); err != nil {
				return err
			}
			if err := copyDir(src, dst); err != nil {
				return err
			}
			continue
		}
		if err := copyFileIfExists(src, dst); err != nil {
			return err
		}
	}
	return nil
}

func nestedPath(parent, child string) bool {
	rel, err := filepath.Rel(filepath.Clean(parent), filepath.Clean(child))
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func dirStats(root string) (int64, int64, error) {
	var files, bytes int64
	if _, err := os.Stat(root); os.IsNotExist(err) {
		return 0, 0, nil
	}
	err := filepath.WalkDir(root, func(_ string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		files++
		bytes += info.Size()
		return nil
	})
	return files, bytes, err
}

func verifyCopiedDir(from, to string) error {
	srcFiles, srcBytes, err := dirStats(from)
	if err != nil {
		return err
	}
	dstFiles, dstBytes, err := dirStats(to)
	if err != nil {
		return err
	}
	if srcFiles != dstFiles || srcBytes != dstBytes {
		return fmt.Errorf("file count/size mismatch: %d/%d != %d/%d", srcFiles, srcBytes, dstFiles, dstBytes)
	}
	return nil
}
