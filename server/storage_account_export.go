package main

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type accountExportManifest struct {
	Format     string           `json:"format"`
	Version    int              `json:"version"`
	CreatedAt  int64            `json:"createdAt"`
	UserID     int64            `json:"userId"`
	Username   string           `json:"username"`
	Blobs      []backupBlobInfo `json:"blobs"`
	AppVersion string           `json:"appVersion"`
}

func (s *Server) handleMyExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w)
		return
	}
	if s.storageWritesBlocked() || s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务或数据恢复进行中，暂时不能导出账号数据")
		return
	}
	u := userFrom(r)
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	uploadLock := &s.uploadLocks[uint64(u.ID)%uint64(len(s.uploadLocks))]
	uploadLock.Lock()
	defer uploadLock.Unlock()
	contentLock := s.userContentLock(u.ID)
	contentLock.Lock()
	defer contentLock.Unlock()

	rows, err := s.store.data.Query(`SELECT id,user_id,sha256,size,name,kind,created_at,backend_id FROM blobs WHERE user_id=? ORDER BY created_at,id`, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取账号文件清单失败")
		return
	}
	blobs := []backupBlobInfo{}
	for rows.Next() {
		var b backupBlobInfo
		var backendID string
		if err := rows.Scan(&b.ID, &b.UserID, &b.Sha256, &b.Size, &b.Name, &b.Kind, &b.CreatedAt, &backendID); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "db_error", "读取账号文件清单失败")
			return
		}
		blobs = append(blobs, b)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取账号文件清单失败")
		return
	}
	manifest := accountExportManifest{
		Format: "iread-account", Version: 1, CreatedAt: time.Now().UnixMilli(),
		UserID: u.ID, Username: u.Username, Blobs: blobs, AppVersion: ireadAppVersion,
	}
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "export_failed", "生成导出清单失败")
		return
	}
	filename := fmt.Sprintf("iread-account-%d-%s-%s.tar.gz", u.ID, safeCachePart(u.Username), time.Now().UTC().Format("20060102-150405"))
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.Method == http.MethodHead {
		return
	}
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	fail := func(err error) {
		log.Printf("account export user %d failed: %v", u.ID, err)
		_ = tw.Close()
		_ = gz.Close()
	}
	if err := writeTarBytes(tw, "manifest.json", manifestBytes, 0o600, time.Now()); err != nil {
		fail(err)
		return
	}
	userRoot := s.files.UserDir(u.ID)
	if _, err := os.Stat(userRoot); err == nil {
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
			name := "users/" + fmt.Sprintf("%d", u.ID) + "/" + filepath.ToSlash(rel)
			if err := tw.WriteHeader(&tar.Header{Name: name, Mode: int64(info.Mode().Perm()), Size: info.Size(), ModTime: info.ModTime()}); err != nil {
				return err
			}
			_, err = io.Copy(tw, f)
			return err
		})
		if walkErr != nil {
			fail(walkErr)
			return
		}
	}
	for _, b := range blobs {
		backendID := s.activeBackendID
		_ = s.store.data.QueryRow(`SELECT backend_id FROM blobs WHERE id=?`, b.ID).Scan(&backendID)
		key, keyErr := s.storageBlobKeyFor(backendID, b.UserID, b.Kind, b.Sha256)
		if keyErr != nil {
			fail(keyErr)
			return
		}
		be, beErr := s.blobBackendFor(backendID)
		if beErr != nil {
			fail(beErr)
			return
		}
		rc, openErr := be.Open(r.Context(), key)
		if openErr != nil {
			fail(openErr)
			return
		}
		name := fmt.Sprintf("blobs/%d/%s/%s", b.UserID, b.Kind, b.Sha256)
		got, copyErr := writeTarReader(tw, name, b.Size, 0o600, time.UnixMilli(b.CreatedAt), rc)
		rc.Close()
		if copyErr != nil || got != b.Sha256 {
			if copyErr != nil {
				fail(copyErr)
			} else {
				fail(fmt.Errorf("校验失败 %s", b.Sha256))
			}
			return
		}
	}
	if err := tw.Close(); err != nil {
		fail(err)
		return
	}
	if err := gz.Close(); err != nil {
		log.Printf("account export user %d close failed: %v", u.ID, err)
		return
	}
	s.store.audit(&u.ID, u.Username, "account_export", fmt.Sprintf("%d blobs", len(blobs)))
}
