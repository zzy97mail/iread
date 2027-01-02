package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

type rangeTestBackend struct {
	data           []byte
	openCalls      int
	openRangeCalls int
	rangeBytes     int64
}

func (b *rangeTestBackend) Name() string { return "range-test" }
func (b *rangeTestBackend) Put(_ context.Context, _ string, r io.Reader, _ int64, _ string) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	b.data = data
	return nil
}
func (b *rangeTestBackend) Open(_ context.Context, _ string) (io.ReadCloser, error) {
	b.openCalls++
	return io.NopCloser(bytes.NewReader(b.data)), nil
}
func (b *rangeTestBackend) OpenRange(_ context.Context, _ string, offset, length int64) (io.ReadCloser, error) {
	b.openRangeCalls++
	b.rangeBytes += length
	return io.NopCloser(bytes.NewReader(b.data[offset : offset+length])), nil
}
func (b *rangeTestBackend) Delete(context.Context, string) error { return nil }
func (b *rangeTestBackend) Health(context.Context) error         { return nil }

// fullOnlyBackend deliberately exposes only BlobBackend (not OpenRange).
type fullOnlyBackend struct{ inner *rangeTestBackend }

func (b *fullOnlyBackend) Name() string { return "full-only" }
func (b *fullOnlyBackend) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error {
	return b.inner.Put(ctx, key, r, size, contentType)
}
func (b *fullOnlyBackend) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	return b.inner.Open(ctx, key)
}
func (b *fullOnlyBackend) Delete(ctx context.Context, key string) error {
	return b.inner.Delete(ctx, key)
}
func (b *fullOnlyBackend) Health(ctx context.Context) error { return b.inner.Health(ctx) }

func newReadTestServer(t *testing.T, backend BlobBackend, cacheBytes int64) (*Server, *UserRow, []byte) {
	t.Helper()
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	result, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "read-test", "", 1<<30, 1)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("0123456789abcdefghijklmnopqrstuvwxyz")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	if _, err := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_read", uid, sha, len(data), "read.pdf", "book", 1, ""); err != nil {
		t.Fatal(err)
	}
	files := NewUserFolders(filepath.Join(dir, "users"))
	if err := files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	srv := &Server{cfg: &Config{DataDir: dir, BlobCacheBytes: cacheBytes}, store: store, files: files, blobs: backend}
	return srv, &UserRow{ID: uid, Username: "read-test", QuotaBytes: 1 << 30}, data
}

func readBlobRequest(srv *Server, u *UserRow, method, rangeHeader, ifRange string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/api/blobs/b_read", nil)
	r = r.WithContext(withUser(r.Context(), u))
	if rangeHeader != "" {
		r.Header.Set("Range", rangeHeader)
	}
	if ifRange != "" {
		r.Header.Set("If-Range", ifRange)
	}
	w := httptest.NewRecorder()
	srv.handleBlobByID(w, r)
	return w
}

func TestBlobHeadAndRangeFastPath(t *testing.T) {
	backend := &rangeTestBackend{data: []byte("0123456789abcdefghijklmnopqrstuvwxyz")}
	srv, u, data := newReadTestServer(t, backend, 0)
	head := readBlobRequest(srv, u, http.MethodHead, "", "")
	if head.Code != http.StatusOK || head.Body.Len() != 0 {
		t.Fatalf("HEAD = %d body=%q", head.Code, head.Body.String())
	}
	if head.Header().Get("Accept-Ranges") != "bytes" || head.Header().Get("Content-Length") != "36" || head.Header().Get("ETag") == "" {
		t.Fatalf("HEAD headers = %#v", head.Header())
	}
	if backend.openCalls != 0 || backend.openRangeCalls != 0 {
		t.Fatalf("HEAD touched backend: open=%d range=%d", backend.openCalls, backend.openRangeCalls)
	}
	part := readBlobRequest(srv, u, http.MethodGet, "bytes=10-19", "")
	if part.Code != http.StatusPartialContent || part.Body.String() != string(data[10:20]) {
		t.Fatalf("range = %d %q", part.Code, part.Body.String())
	}
	if part.Header().Get("Content-Range") != "bytes 10-19/36" || part.Header().Get("Content-Length") != "10" {
		t.Fatalf("range headers = %#v", part.Header())
	}
	if backend.openCalls != 0 || backend.openRangeCalls != 1 || backend.rangeBytes != 10 {
		t.Fatalf("range read backend: open=%d rangeCalls=%d bytes=%d", backend.openCalls, backend.openRangeCalls, backend.rangeBytes)
	}
	if srv.readMetrics.RangeDirectRequests.Load() != 1 || srv.readMetrics.RangeDirectBytes.Load() != 10 || srv.readMetrics.HeadRequests.Load() != 1 {
		t.Fatalf("read metrics = %#v", srv.readMetrics.snapshot())
	}
	suffix := readBlobRequest(srv, u, http.MethodGet, "bytes=-4", "")
	if suffix.Code != http.StatusPartialContent || suffix.Body.String() != string(data[len(data)-4:]) {
		t.Fatalf("suffix range = %d %q", suffix.Code, suffix.Body.String())
	}
	invalid := readBlobRequest(srv, u, http.MethodGet, "bytes=999-1000", "")
	if invalid.Code != http.StatusRequestedRangeNotSatisfiable || invalid.Header().Get("Content-Range") != "bytes */36" {
		t.Fatalf("invalid range = %d headers=%#v", invalid.Code, invalid.Header())
	}
}

func TestBlobRangeFallsBackAndCachesFull(t *testing.T) {
	backend := &fullOnlyBackend{inner: &rangeTestBackend{data: []byte("0123456789abcdefghijklmnopqrstuvwxyz")}}
	srv, u, data := newReadTestServer(t, backend, 1<<20)
	part := readBlobRequest(srv, u, http.MethodGet, "bytes=2-5", "")
	if part.Code != http.StatusPartialContent || part.Body.String() != string(data[2:6]) {
		t.Fatalf("fallback range = %d %q", part.Code, part.Body.String())
	}
	if backend.inner.openCalls != 1 || backend.inner.openRangeCalls != 0 {
		t.Fatalf("fallback backend calls = open %d range %d", backend.inner.openCalls, backend.inner.openRangeCalls)
	}
	if srv.readMetrics.RangeFallback.Load() != 1 || srv.readMetrics.RangeFallbackUnsup.Load() != 1 || srv.readMetrics.FullDownloads.Load() != 1 {
		t.Fatalf("fallback metrics = %#v", srv.readMetrics.snapshot())
	}
	// The fallback populated the full cache; a second range must not touch the
	// backend again.
	second := readBlobRequest(srv, u, http.MethodGet, "bytes=2-5", "")
	if second.Code != http.StatusPartialContent || second.Body.String() != string(data[2:6]) {
		t.Fatalf("cached range = %d %q", second.Code, second.Body.String())
	}
	if backend.inner.openCalls != 1 || backend.inner.openRangeCalls != 0 {
		t.Fatalf("cached range touched backend: open=%d range=%d", backend.inner.openCalls, backend.inner.openRangeCalls)
	}
	if srv.readMetrics.CacheHits.Load() != 1 {
		t.Fatalf("cache hits = %d", srv.readMetrics.CacheHits.Load())
	}
	head := readBlobRequest(srv, u, http.MethodHead, "", "")
	if head.Header().Get("Accept-Ranges") != "none" {
		t.Fatalf("unsupported backend advertised range: %q", head.Header().Get("Accept-Ranges"))
	}
}

func TestBlobIfRangeAndFullDownloadMetrics(t *testing.T) {
	backend := &rangeTestBackend{data: []byte("0123456789abcdefghijklmnopqrstuvwxyz")}
	srv, u, _ := newReadTestServer(t, backend, 1<<20)
	head := readBlobRequest(srv, u, http.MethodHead, "", "")
	etag := head.Header().Get("ETag")
	if !strings.HasPrefix(etag, `"`) {
		t.Fatalf("etag = %q", etag)
	}
	full := readBlobRequest(srv, u, http.MethodGet, "bytes=0-3", `"not-this-etag"`)
	if full.Code != http.StatusOK || full.Body.Len() != 36 {
		t.Fatalf("if-range mismatch = %d len=%d", full.Code, full.Body.Len())
	}
	if backend.openCalls != 1 {
		t.Fatalf("if-range mismatch open calls = %d", backend.openCalls)
	}
	second := readBlobRequest(srv, u, http.MethodGet, "bytes=0-3", etag)
	if second.Code != http.StatusPartialContent || second.Body.String() != "0123" {
		t.Fatalf("if-range match = %d %q", second.Code, second.Body.String())
	}
	if srv.readMetrics.FullDownloads.Load() != 1 || srv.readMetrics.FullDownloadBytes.Load() != 36 {
		t.Fatalf("full read metrics = %#v", srv.readMetrics.snapshot())
	}
}
