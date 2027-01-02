package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (s *Server) blobCacheRoot() string { return filepath.Join(s.cfg.DataDir, "cache", "blobs") }
func (s *Server) blobCacheTemp() string { return filepath.Join(s.cfg.DataDir, "cache", "tmp") }

func safeCachePart(value string) string {
	if value != "" && strings.IndexFunc(value, func(r rune) bool {
		return !(r == '_' || r == '-' || r == '.' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z'))
	}) == -1 {
		return value
	}
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:8])
}

func (s *Server) blobCachePath(backendID string, uid int64, kind, sha string) string {
	if backendID == "" {
		backendID = s.activeBackendID
	}
	return filepath.Join(s.blobCacheRoot(), safeCachePart(backendID), strconv.FormatInt(uid, 10), safeCachePart(kind), safeCachePart(sha))
}

func (s *Server) cacheSize() (int64, int) {
	var total int64
	count := 0
	_ = filepath.WalkDir(s.blobCacheRoot(), func(_ string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		if info, err := entry.Info(); err == nil {
			total += info.Size()
			count++
		}
		return nil
	})
	return total, count
}

func (s *Server) cacheSizeForUser(uid int64) int64 {
	uidPart := strconv.FormatInt(uid, 10)
	var total int64
	_ = filepath.WalkDir(s.blobCacheRoot(), func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(s.blobCacheRoot(), path)
		if err != nil {
			return nil
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) >= 4 && parts[1] == uidPart {
			if info, err := entry.Info(); err == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func (s *Server) pruneBlobCache(keep int64) (int64, error) {
	if keep <= 0 {
		return s.clearBlobCache()
	}
	type entry struct {
		path string
		size int64
		at   time.Time
	}
	entries := []entry{}
	var total int64
	_ = filepath.WalkDir(s.blobCacheRoot(), func(path string, item os.DirEntry, err error) error {
		if err != nil || item.IsDir() {
			return nil
		}
		info, err := item.Info()
		if err != nil {
			return nil
		}
		total += info.Size()
		entries = append(entries, entry{path: path, size: info.Size(), at: info.ModTime()})
		return nil
	})
	if total <= keep {
		return 0, nil
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].at.Before(entries[j].at) })
	var removed int64
	for _, item := range entries {
		if total <= keep {
			break
		}
		if err := os.Remove(item.path); err == nil {
			total -= item.size
			removed += item.size
		}
	}
	return removed, nil
}

func (s *Server) ensureBlobCacheSpace(needed int64) {
	if s.cfg.BlobCacheBytes <= 0 {
		return
	}
	target := s.cfg.BlobCacheBytes - needed
	if target < 0 {
		target = 0
	}
	_, _ = s.pruneBlobCache(target)
}

func (s *Server) clearBlobCache() (int64, error) {
	total, _ := s.cacheSize()
	if err := os.RemoveAll(s.blobCacheRoot()); err != nil {
		return 0, err
	}
	return total, nil
}

func (s *Server) clearUserBlobCache(uid int64) (int64, error) {
	uidPart := strconv.FormatInt(uid, 10)
	paths := []string{}
	var total int64
	_ = filepath.WalkDir(s.blobCacheRoot(), func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(s.blobCacheRoot(), path)
		if err != nil {
			return nil
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) >= 4 && parts[1] == uidPart {
			if info, err := entry.Info(); err == nil {
				total += info.Size()
				paths = append(paths, path)
			}
		}
		return nil
	})
	for _, path := range paths {
		_ = os.Remove(path)
	}
	return total, nil
}

func (s *Server) removeCachedBlob(backendID string, uid int64, kind, sha string) {
	_ = os.Remove(s.blobCachePath(backendID, uid, kind, sha))
}

func (s *Server) cleanupStorageTemp() {
	_ = os.RemoveAll(s.blobCacheTemp())
	_ = os.MkdirAll(s.blobCacheTemp(), 0o700)
	// These directories only contain per-request upload/serve/restore temporary
	// files. Local book blobs live under books/files and fonts/files, not here.
	rows, err := s.store.db.Query(`SELECT id FROM users`)
	if err == nil {
		ids := []int64{}
		for rows.Next() {
			var id int64
			if rows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		rows.Close()
		for _, id := range ids {
			cache := filepath.Join(s.files.UserDir(id), "cache")
			_ = os.RemoveAll(cache)
			_ = os.MkdirAll(cache, 0o700)
		}
	}
}

// cachedBlobFile returns a file for serving Range requests. Remote blobs are
// copied to the persistent cache (bounded by BlobCacheBytes); local blobs are
// served directly by the caller. When caching is disabled a temp file is used.
// cachedBlobIfPresent reports an existing complete cache entry without
// downloading the object. Range reads use this before asking the backend for
// only the requested bytes.
func (s *Server) cachedBlobIfPresent(backendID string, uid int64, kind, sha string, size int64) (string, bool) {
	if s.cfg.BlobCacheBytes <= 0 || size > s.cfg.BlobCacheBytes {
		return "", false
	}
	cachePath := s.blobCachePath(backendID, uid, kind, sha)
	info, err := os.Stat(cachePath)
	if err != nil || info.Size() != size {
		return "", false
	}
	now := time.Now()
	_ = os.Chtimes(cachePath, now, now)
	return cachePath, true
}

func (s *Server) cachedBlobFile(ctx context.Context, backend BlobBackend, backendID string, uid int64, kind, name, sha string, size int64, key string) (string, func(), error) {
	cacheEnabled := s.cfg.BlobCacheBytes > 0 && size <= s.cfg.BlobCacheBytes
	cachePath := s.blobCachePath(backendID, uid, kind, sha)
	if cacheEnabled {
		if info, err := os.Stat(cachePath); err == nil && info.Size() == size {
			s.readMetrics.CacheHits.Add(1)
			now := time.Now()
			_ = os.Chtimes(cachePath, now, now)
			return cachePath, func() {}, nil
		}
	}
	s.readMetrics.CacheMisses.Add(1)
	if err := os.MkdirAll(s.blobCacheTemp(), 0o700); err != nil {
		return "", func() {}, err
	}
	tmp, err := os.CreateTemp(s.blobCacheTemp(), "blob-*")
	if err != nil {
		return "", func() {}, err
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }
	rc, err := backend.Open(ctx, key)
	if err != nil {
		tmp.Close()
		cleanup()
		return "", func() {}, err
	}
	defer rc.Close()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), rc)
	closeErr := tmp.Close()
	if err != nil || closeErr != nil {
		cleanup()
		return "", func() {}, fmt.Errorf("download blob: %w", err)
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != sha {
		cleanup()
		return "", func() {}, errors.New("downloaded blob checksum mismatch")
	}
	s.readMetrics.FullDownloads.Add(1)
	s.readMetrics.FullDownloadBytes.Add(n)
	if !cacheEnabled {
		return tmpPath, cleanup, nil
	}
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o700); err != nil {
		cleanup()
		return "", func() {}, err
	}
	s.ensureBlobCacheSpace(size)
	if err := os.Rename(tmpPath, cachePath); err != nil {
		cleanup()
		return "", func() {}, err
	}
	return cachePath, func() {}, nil
}
