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
	writeJSON(w, http.StatusOK, map[string]any{
		"usersRoot": s.files.Root(),
		"userDir":   s.files.UserDir(u.ID),
		"layout":    userFolderNames(),
		"size":      s.files.Size(u.ID),
		"folders":   s.files.FolderSizes(u.ID),
	})
}

func (s *Server) handleAdminStorageChange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPatch && r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	var req struct {
		UsersRoot string `json:"usersRoot"`
	}
	if err := decodeJSON(r, &req); err != nil || strings.TrimSpace(req.UsersRoot) == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "请填写用户数据目录")
		return
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	oldRoot := s.files.Root()
	newRoot := strings.TrimSpace(req.UsersRoot)
	if !filepath.IsAbs(newRoot) {
		writeErr(w, http.StatusBadRequest, "bad_request", "请填写绝对目录路径")
		return
	}
	newRoot = filepath.Clean(newRoot)
	if newRoot == filepath.Clean(oldRoot) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "usersRoot": newRoot, "unchanged": true})
		return
	}
	if nestedPath(oldRoot, newRoot) || nestedPath(newRoot, oldRoot) {
		writeErr(w, http.StatusBadRequest, "bad_request", "新旧目录不能互相包含")
		return
	}
	if entries, err := os.ReadDir(newRoot); err == nil && len(entries) > 0 {
		writeErr(w, http.StatusConflict, "not_empty", "目标目录非空，请选择空目录或新建目录")
		return
	} else if err != nil && !os.IsNotExist(err) {
		writeErr(w, http.StatusBadRequest, "io_error", err.Error())
		return
	}
	if err := os.MkdirAll(newRoot, 0o755); err != nil {
		writeErr(w, http.StatusBadRequest, "io_error", "无法创建目标目录")
		return
	}
	if err := copyDir(oldRoot, newRoot); err != nil {
		_ = os.RemoveAll(newRoot)
		writeErr(w, http.StatusInternalServerError, "io_error", "迁移用户文件失败")
		return
	}
	if err := verifyCopiedDir(oldRoot, newRoot); err != nil {
		_ = os.RemoveAll(newRoot)
		writeErr(w, http.StatusInternalServerError, "io_error", "迁移用户文件校验失败")
		return
	}
	if err := s.store.setSetting("user_data_dir", newRoot); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "保存目录设置失败")
		return
	}
	s.files.SetRoot(newRoot)
	if s.cfg.StorageBackend == "" || strings.EqualFold(s.cfg.StorageBackend, "local") {
		s.cfg.StorageLocalDir = newRoot
		s.blobs = &localBackend{dir: newRoot}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "usersRoot": newRoot, "oldRoot": oldRoot})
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
