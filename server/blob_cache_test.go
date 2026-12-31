package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type cacheTestBackend struct {
	data  []byte
	opens int
}

func (b *cacheTestBackend) Name() string                                                { return "test" }
func (b *cacheTestBackend) Put(context.Context, string, io.Reader, int64, string) error { return nil }
func (b *cacheTestBackend) Open(context.Context, string) (io.ReadCloser, error) {
	b.opens++
	return io.NopCloser(bytes.NewReader(b.data)), nil
}
func (b *cacheTestBackend) Delete(context.Context, string) error { return nil }
func (b *cacheTestBackend) Health(context.Context) error         { return nil }

func TestRemoteBlobCacheReuseAndLimit(t *testing.T) {
	dir := t.TempDir()
	srv := &Server{cfg: &Config{DataDir: dir, BlobCacheBytes: 1 << 20}}
	data := []byte("cached book bytes")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	backend := &cacheTestBackend{data: data}
	path, cleanup, err := srv.cachedBlobFile(context.Background(), backend, "be_test", 1, "book", "book.epub", sha, int64(len(data)), "u/1/books/files/"+sha)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if backend.opens != 1 {
		t.Fatalf("opens = %d, want 1", backend.opens)
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("cache file = %q err=%v", got, err)
	}
	_, cleanup2, err := srv.cachedBlobFile(context.Background(), backend, "be_test", 1, "book", "book.epub", sha, int64(len(data)), "u/1/books/files/"+sha)
	if err != nil {
		t.Fatal(err)
	}
	cleanup2()
	if backend.opens != 1 {
		t.Fatalf("cache hit reopened backend: opens = %d", backend.opens)
	}
	if size, _ := srv.cacheSize(); size != int64(len(data)) {
		t.Fatalf("cache size = %d, want %d", size, len(data))
	}
}

func TestBlobCacheDisabledAndPruned(t *testing.T) {
	dir := t.TempDir()
	srv := &Server{cfg: &Config{DataDir: dir, BlobCacheBytes: 0}}
	data := []byte("temporary")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	backend := &cacheTestBackend{data: data}
	path, cleanup, err := srv.cachedBlobFile(context.Background(), backend, "be_test", 1, "book", "book.epub", sha, int64(len(data)), "key")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	cleanup()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("disabled cache temp file was not cleaned: %v", err)
	}
	srv.cfg.BlobCacheBytes = 10
	oldPath := srv.blobCachePath("be_test", 1, "book", sha)
	if err := os.MkdirAll(filepath.Dir(oldPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldPath, []byte("older"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-time.Hour)
	_ = os.Chtimes(oldPath, oldTime, oldTime)
	newPath := srv.blobCachePath("be_test", 2, "book", sha)
	if err := os.MkdirAll(filepath.Dir(newPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, []byte("newer"), 0o600); err != nil {
		t.Fatal(err)
	}
	removed, err := srv.pruneBlobCache(6)
	if err != nil || removed == 0 {
		t.Fatalf("prune removed=%d err=%v", removed, err)
	}
	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Fatalf("old cache file should have been pruned")
	}
	if _, err := os.Stat(newPath); err != nil {
		t.Fatalf("new cache file was pruned: %v", err)
	}
}
