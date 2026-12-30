package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestAdminStorageRootMigration(t *testing.T) {
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "storage-test", "", 1<<20, 1)
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	root1 := filepath.Join(dir, "users1")
	files := NewUserFolders(root1)
	if err := files.SaveUser(uid, []StoredItem{{Kind: "progress", ID: "book-1", HLC: "1-a", Data: json.RawMessage(`{"fraction":0.5}`)}}, nil, nil); err != nil {
		t.Fatal(err)
	}
	srv := &Server{
		cfg:   &Config{DataDir: dir, StorageBackend: "local", StorageLocalDir: root1},
		store: store,
		files: files,
		blobs: &localBackend{dir: root1},
	}
	root2 := filepath.Join(dir, "users2")
	body, _ := json.Marshal(map[string]string{"usersRoot": root2})
	r := httptest.NewRequest(http.MethodPatch, "/api/admin/storage", bytes.NewReader(body))
	w := httptest.NewRecorder()
	srv.handleAdminStorageChange(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if srv.files.Root() != root2 {
		t.Fatalf("root=%q, want %q", srv.files.Root(), root2)
	}
	if _, err := os.Stat(filepath.Join(root2, "1", "progress", "progress.json")); err != nil {
		t.Fatalf("migrated progress file missing: %v", err)
	}
	if got := store.getSetting("user_data_dir", ""); got != root2 {
		t.Fatalf("user_data_dir=%q, want %q", got, root2)
	}
	if _, err := os.Stat(filepath.Join(root1, "1", "progress", "progress.json")); err != nil {
		t.Fatalf("old root should remain for rollback: %v", err)
	}
}
