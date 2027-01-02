package main

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestUploadSessionResumesAfterStoreReopen(t *testing.T) {
	backend := &uploadTestBackend{}
	srv, u, dir := newUploadTestServer(t, backend, 1<<20)
	data := []byte(strings.Repeat("restart", 600))
	sha := shaOf(data)
	create := uploadJSON(t, srv, u, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "restart.txt", "size": len(data), "sha256": sha})
	var created struct {
		UploadID string `json:"uploadId"`
	}
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if got := uploadCall(srv, u, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset=0", data[:len(data)/2]); got.Code != http.StatusOK {
		t.Fatalf("first chunk = %d: %s", got.Code, got.Body)
	}
	// Simulate a server restart: close and reopen the persistent stores and
	// create a fresh Server over the same data directory.
	_ = srv.store.data.Close()
	_ = srv.store.db.Close()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	restarted := &Server{cfg: &Config{DataDir: dir}, store: store, files: NewUserFolders(filepath.Join(dir, "users")), blobs: &localBackend{dir: filepath.Join(dir, "blobs")}}
	restarted.cleanupUploadSessions()
	resume := uploadJSON(t, restarted, &UserRow{ID: u.ID, Username: u.Username, QuotaBytes: u.QuotaBytes}, http.MethodPost, "/api/uploads", map[string]any{"kind": "book", "name": "restart.txt", "size": len(data), "sha256": sha})
	var resumed struct {
		UploadID string `json:"uploadId"`
		Received int64  `json:"received"`
	}
	if err := json.Unmarshal(resume.Body.Bytes(), &resumed); err != nil {
		t.Fatal(err)
	}
	if resumed.UploadID != created.UploadID || resumed.Received != int64(len(data)/2) {
		t.Fatalf("resume after reopen = %+v, want %s at %d", resumed, created.UploadID, len(data)/2)
	}
	part := uploadCall(restarted, &UserRow{ID: u.ID, Username: u.Username, QuotaBytes: u.QuotaBytes}, http.MethodPut, "/api/uploads/"+created.UploadID+"?offset="+strconv.Itoa(len(data)/2), data[len(data)/2:])
	if part.Code != http.StatusOK {
		t.Fatalf("final chunk = %d: %s", part.Code, part.Body)
	}
	complete := uploadCall(restarted, &UserRow{ID: u.ID, Username: u.Username, QuotaBytes: u.QuotaBytes}, http.MethodPost, "/api/uploads/"+created.UploadID+"/complete", nil)
	if complete.Code != http.StatusCreated {
		t.Fatalf("complete after reopen = %d: %s", complete.Code, complete.Body)
	}
}
