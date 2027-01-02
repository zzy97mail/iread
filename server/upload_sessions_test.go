package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type uploadTestBackend struct {
	putCalls       int
	multipartCalls int
	objects        map[string][]byte
}

func (b *uploadTestBackend) Name() string { return "fake" }
func (b *uploadTestBackend) Put(_ context.Context, key string, r io.Reader, size int64, _ string) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if int64(len(data)) != size {
		return errors.New("short put")
	}
	if b.objects == nil {
		b.objects = map[string][]byte{}
	}
	b.putCalls++
	b.objects[key] = data
	return nil
}
func (b *uploadTestBackend) Open(_ context.Context, key string) (io.ReadCloser, error) {
	data, ok := b.objects[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}
func (b *uploadTestBackend) Delete(_ context.Context, key string) error {
	delete(b.objects, key)
	return nil
}
func (b *uploadTestBackend) Health(context.Context) error { return nil }
func (b *uploadTestBackend) PutMultipart(_ context.Context, key string, file *os.File, size int64, _ string) error {
	data, err := io.ReadAll(file)
	if err != nil {
		return err
	}
	if int64(len(data)) != size {
		return errors.New("short multipart put")
	}
	if b.objects == nil {
		b.objects = map[string][]byte{}
	}
	b.multipartCalls++
	b.objects[key] = data
	return nil
}

func newUploadTestServer(t *testing.T, backend BlobBackend, quota int64) (*Server, *UserRow, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	result, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "upload-test", "", quota, 1)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	files := NewUserFolders(filepath.Join(dir, "users"))
	if err := files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	if backend == nil {
		backend = &localBackend{dir: filepath.Join(dir, "blobs")}
	}
	srv := &Server{cfg: &Config{DataDir: dir}, store: store, files: files, blobs: backend}
	return srv, &UserRow{ID: uid, Username: "upload-test", QuotaBytes: quota}, dir
}

func uploadCall(srv *Server, u *UserRow, method, path string, data []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	if path == "/api/uploads" {
		srv.handleUploads(w, r)
	} else {
		srv.handleUploadByID(w, r, u)
	}
	return w
}

func uploadJSON(t *testing.T, srv *Server, u *UserRow, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	return uploadCall(srv, u, method, path, data)
}

func shaOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestUploadSessionResumesAndCompletes(t *testing.T) {
	backend := &uploadTestBackend{}
	srv, u, _ := newUploadTestServer(t, backend, 1<<20)
	data := []byte(strings.Repeat("abcdef", 300))
	sha := shaOf(data)
	create := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "book.txt", "size": len(data), "sha256": sha})
	if create.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", create.Code, create.Body)
	}
	var created struct {
		UploadID  string `json:"uploadId"`
		ChunkSize int64  `json:"chunkSize"`
	}
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.UploadID == "" || created.ChunkSize <= 0 {
		t.Fatalf("create response = %+v", created)
	}
	part := uploadCall(srv, u, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset=0", data)
	if part.Code != http.StatusOK {
		t.Fatalf("chunk status = %d: %s", part.Code, part.Body)
	}
	// A retry with the same checksum must return the same session and offset.
	resume := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "book.txt", "size": len(data), "sha256": sha})
	if resume.Code != http.StatusOK {
		t.Fatalf("resume status = %d: %s", resume.Code, resume.Body)
	}
	var resumed struct {
		UploadID  string `json:"uploadId"`
		Received  int64  `json:"received"`
		ChunkSize int64  `json:"chunkSize"`
	}
	if err := json.Unmarshal(resume.Body.Bytes(), &resumed); err != nil {
		t.Fatal(err)
	}
	if resumed.UploadID != created.UploadID || resumed.Received != int64(len(data)) {
		t.Fatalf("resume = %+v, want session %s at full offset", resumed, created.UploadID)
	}
	complete := uploadCall(srv, u, http.MethodPost, "/api/uploads/"+created.UploadID+"/complete", nil)
	if complete.Code != http.StatusCreated {
		t.Fatalf("complete status = %d: %s", complete.Code, complete.Body)
	}
	var done struct {
		Blob BlobMeta `json:"blob"`
	}
	if err := json.Unmarshal(complete.Body.Bytes(), &done); err != nil {
		t.Fatal(err)
	}
	if done.Blob.Sha256 != sha || done.Blob.Size != int64(len(data)) || done.Blob.Kind != "book" {
		t.Fatalf("blob = %+v", done.Blob)
	}
	if backend.putCalls != 1 || backend.multipartCalls != 0 {
		t.Fatalf("backend calls put=%d multipart=%d", backend.putCalls, backend.multipartCalls)
	}
	session, err := srv.store.uploadSession(created.UploadID)
	if err != nil || session == nil {
		t.Fatalf("session lookup: %+v err=%v", session, err)
	}
	if session.Status != uploadSessionStatusDone || session.CompletedBlobID != done.Blob.ID || session.ReservedBytes != 0 {
		t.Fatalf("final session = %+v", session)
	}
	if _, err := os.Stat(srv.uploadSessionPath(u.ID, created.UploadID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary upload file remains: %v", err)
	}
	duplicate := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "book.txt", "size": len(data), "sha256": sha})
	if duplicate.Code != http.StatusOK || !strings.Contains(duplicate.Body.String(), `"duplicate":true`) {
		t.Fatalf("duplicate response = %d %s", duplicate.Code, duplicate.Body)
	}
}

func TestUploadSessionChunkErrorsExpiryAndQuota(t *testing.T) {
	backend := &uploadTestBackend{}
	srv, u, _ := newUploadTestServer(t, backend, 1<<20)
	data := []byte(strings.Repeat("x", 1000))
	sha := shaOf(data)
	create := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "book.txt", "size": len(data), "sha256": sha})
	var created struct {
		UploadID string `json:"uploadId"`
	}
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if wrong := uploadCall(srv, u, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset=10", data[:10]); wrong.Code != http.StatusConflict {
		t.Fatalf("wrong offset status = %d: %s", wrong.Code, wrong.Body)
	}
	if incomplete := uploadCall(srv, u, http.MethodPost, "/api/uploads/"+created.UploadID+"/complete", nil); incomplete.Code != http.StatusConflict {
		t.Fatalf("incomplete status = %d: %s", incomplete.Code, incomplete.Body)
	}
	if bad := uploadCall(srv, u, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset=0", []byte(strings.Repeat("y", len(data)))); bad.Code != http.StatusOK {
		t.Fatalf("bad data chunk status = %d: %s", bad.Code, bad.Body)
	}
	if badComplete := uploadCall(srv, u, http.MethodPost, "/api/uploads/"+created.UploadID+"/complete", nil); badComplete.Code != http.StatusUnprocessableEntity {
		t.Fatalf("bad checksum complete status = %d: %s", badComplete.Code, badComplete.Body)
	}
	if got := uploadCall(srv, u, http.MethodGet, "/api/uploads/"+created.UploadID, nil); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"received":1000`) {
		t.Fatalf("get after bad checksum = %d %s", got.Code, got.Body)
	}
	if _, err := srv.store.uploadSession(created.UploadID); err != nil {
		t.Fatal(err)
	}
	if cancel := uploadCall(srv, u, http.MethodDelete, "/api/uploads/"+created.UploadID, nil); cancel.Code != http.StatusOK {
		t.Fatalf("cancel status = %d: %s", cancel.Code, cancel.Body)
	}
	session, err := srv.store.uploadSession(created.UploadID)
	if err != nil || session == nil {
		t.Fatal(err)
	}
	if session.Status != uploadSessionStatusAbort || session.ReservedBytes != 0 {
		t.Fatalf("cancelled session = %+v", session)
	}
	if _, err := os.Stat(srv.uploadSessionPath(u.ID, created.UploadID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled temp file remains: %v", err)
	}
	if tooLarge := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "large.txt", "size": 1 << 21, "sha256": strings.Repeat("a", 64)}); tooLarge.Code != http.StatusInsufficientStorage {
		t.Fatalf("quota status = %d: %s", tooLarge.Code, tooLarge.Body)
	}
}

func TestUploadSessionUsesMultipartForLargeS3(t *testing.T) {
	backend := &uploadTestBackend{}
	srv, u, _ := newUploadTestServer(t, backend, 16<<20)
	data := bytes.Repeat([]byte{7}, int(uploadChunkSize*2)+17)
	sha := shaOf(data)
	create := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "large.txt", "size": len(data), "sha256": sha})
	var created struct {
		UploadID string `json:"uploadId"`
	}
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	for offset := 0; offset < len(data); offset += int(uploadChunkSize) {
		end := offset + int(uploadChunkSize)
		if end > len(data) {
			end = len(data)
		}
		part := uploadCall(srv, u, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset="+strconv.Itoa(offset), data[offset:end])
		if part.Code != http.StatusOK {
			t.Fatalf("chunk %d status = %d: %s", offset, part.Code, part.Body)
		}
	}
	complete := uploadCall(srv, u, http.MethodPost, "/api/uploads/"+created.UploadID+"/complete", nil)
	if complete.Code != http.StatusCreated {
		t.Fatalf("complete status = %d: %s", complete.Code, complete.Body)
	}
	if backend.multipartCalls != 1 || backend.putCalls != 0 {
		t.Fatalf("large S3 path put=%d multipart=%d", backend.putCalls, backend.multipartCalls)
	}
}
