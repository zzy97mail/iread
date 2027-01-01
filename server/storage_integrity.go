package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type integrityIssue struct {
	ID     string `json:"id"`
	UserID int64  `json:"userId"`
	Sha256 string `json:"sha256,omitempty"`
	Kind   string `json:"kind,omitempty"`
	Error  string `json:"error,omitempty"`
}

type integrityReport struct {
	Checked          int64            `json:"checked"`
	OK               int64            `json:"ok"`
	Missing          int64            `json:"missing"`
	Mismatch         int64            `json:"mismatch"`
	MissingItems     []integrityIssue `json:"missingItems"`
	MismatchItems    []integrityIssue `json:"mismatchItems"`
	OrphanCache      int64            `json:"orphanCache"`
	OrphanCacheBytes int64            `json:"orphanCacheBytes"`
	OrphanLocal      int64            `json:"orphanLocal"`
	OrphanLocalBytes int64            `json:"orphanLocalBytes"`
	Truncated        bool             `json:"truncated"`
	FinishedAt       int64            `json:"finishedAt"`
}

func (s *Server) storageIntegrityReport(ctx context.Context) (*integrityReport, error) {
	report := &integrityReport{MissingItems: []integrityIssue{}, MismatchItems: []integrityIssue{}}
	rows, err := s.store.data.Query(`SELECT id,user_id,sha256,size,name,kind,backend_id FROM blobs ORDER BY id`)
	if err != nil {
		return nil, err
	}
	type blobRow struct {
		id, sha, name, kind, backendID string
		uid, size                      int64
	}
	blobs := []blobRow{}
	for rows.Next() {
		var b blobRow
		if err := rows.Scan(&b.id, &b.uid, &b.sha, &b.size, &b.name, &b.kind, &b.backendID); err != nil {
			rows.Close()
			return nil, err
		}
		blobs = append(blobs, b)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	kindByID := map[string]string{}
	localRootByID := map[string]string{}
	localRoots := map[string]bool{filepath.Clean(s.files.Root()): true}
	if brs, err := s.store.storageBackendRows(); err == nil {
		for _, row := range brs {
			kindByID[row.ID] = row.Kind
			if row.Kind == "local" {
				cfg, cfgErr := decryptStorageConfig(s.configKey, row.ConfigEnc)
				if cfgErr != nil {
					continue
				}
				root := effectiveLocalDir(cfg, s.files.Root())
				localRootByID[row.ID] = root
				localRoots[filepath.Clean(root)] = true
			}
		}
	}
	expectedCache := map[string]bool{}
	expectedLocal := map[string]bool{}
	addDetail := func(list *[]integrityIssue, issue integrityIssue) {
		if len(*list) < 50 {
			*list = append(*list, issue)
		} else {
			report.Truncated = true
		}
	}
	for _, b := range blobs {
		report.Checked++
		backendID := b.backendID
		if backendID == "" {
			backendID = s.activeBackendID
		}
		kind := kindByID[backendID]
		if kind == "" {
			kind = s.cfg.StorageBackend
		}
		if kind == "local" {
			root := localRootByID[backendID]
			if root == "" {
				root = s.files.Root()
			}
			expectedLocal[filepath.Clean(filepath.Join(root, blobKey(b.uid, b.kind, b.sha)))] = true
		} else {
			expectedCache[filepath.Clean(s.blobCachePath(backendID, b.uid, b.kind, b.sha))] = true
		}
		key, keyErr := s.storageBlobKeyFor(backendID, b.uid, b.kind, b.sha)
		if keyErr != nil {
			report.Missing++
			addDetail(&report.MissingItems, integrityIssue{ID: b.id, UserID: b.uid, Sha256: b.sha, Kind: b.kind, Error: keyErr.Error()})
			continue
		}
		be, beErr := s.blobBackendFor(backendID)
		if beErr != nil {
			report.Missing++
			addDetail(&report.MissingItems, integrityIssue{ID: b.id, UserID: b.uid, Sha256: b.sha, Kind: b.kind, Error: beErr.Error()})
			continue
		}
		rc, openErr := be.Open(ctx, key)
		if openErr != nil {
			report.Missing++
			addDetail(&report.MissingItems, integrityIssue{ID: b.id, UserID: b.uid, Sha256: b.sha, Kind: b.kind, Error: openErr.Error()})
			continue
		}
		h := sha256.New()
		n, copyErr := io.Copy(h, rc)
		rc.Close()
		if copyErr != nil || n != b.size || hex.EncodeToString(h.Sum(nil)) != b.sha {
			report.Mismatch++
			detail := fmt.Sprintf("实际大小 %d，期望 %d", n, b.size)
			if copyErr != nil {
				detail = copyErr.Error()
			}
			addDetail(&report.MismatchItems, integrityIssue{ID: b.id, UserID: b.uid, Sha256: b.sha, Kind: b.kind, Error: detail})
			continue
		}
		report.OK++
	}
	if err := filepath.WalkDir(s.blobCacheRoot(), func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() {
			return nil
		}
		if !expectedCache[filepath.Clean(path)] {
			if info, err := entry.Info(); err == nil {
				report.OrphanCache++
				report.OrphanCacheBytes += info.Size()
			}
		}
		return nil
	}); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for root := range localRoots {
		if _, err := os.Stat(root); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil || entry.IsDir() {
				return nil
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return nil
			}
			rel = filepath.ToSlash(rel)
			if !strings.Contains(rel, "/books/files/") && !strings.Contains(rel, "/fonts/files/") {
				return nil
			}
			if !expectedLocal[filepath.Clean(path)] {
				if info, err := entry.Info(); err == nil {
					report.OrphanLocal++
					report.OrphanLocalBytes += info.Size()
				}
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}
	report.FinishedAt = time.Now().UnixMilli()
	return report, nil
}

func (s *Server) handleStorageIntegrity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	if s.restoreActive.Load() {
		writeErr(w, http.StatusServiceUnavailable, "restore_in_progress", "数据恢复中")
		return
	}
	if s.storageWritesBlocked() {
		writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储任务进行中，请在完成后检查完整性")
		return
	}
	report, err := s.storageIntegrityReport(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "integrity_failed", "完整性检查失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, report)
}
