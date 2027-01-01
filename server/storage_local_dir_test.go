package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func newLocalDirTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	root := filepath.Join(dir, "users")
	srv := &Server{cfg: &Config{DataDir: dir, DBPath: filepath.Join(dir, "accounts.sqlite"), StorageBackend: "local"}, store: store, files: NewUserFolders(root)}
	if err := srv.initStorageBackends(root); err != nil {
		t.Fatal(err)
	}
	return srv, root
}

func createLocalDirBackend(t *testing.T, srv *Server, name, localDir string) (int, string) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{
		"kind": "local", "name": name,
		"config": map[string]any{"localDir": localDir},
	})
	r := httptest.NewRequest(http.MethodPost, "/api/admin/storage/backends", bytes.NewReader(payload))
	w := httptest.NewRecorder()
	srv.handleStorageBackends(w, r)
	var response struct {
		Backend struct {
			ID string `json:"id"`
		} `json:"backend"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &response)
	return w.Code, response.Backend.ID
}

func activateLocalDirBackend(t *testing.T, srv *Server, id string) int {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/api/admin/storage/backends/"+id+"/activate", nil)
	w := httptest.NewRecorder()
	srv.handleStorageBackendByID(w, r)
	return w.Code
}

func waitLocalDirJob(t *testing.T, srv *Server, id string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		job, err := srv.store.storageJob(id)
		if err != nil {
			t.Fatal(err)
		}
		if job != nil && job.State == "done" {
			return
		}
		if job != nil && job.State == "failed" {
			t.Fatalf("job %s failed: %s", id, job.Error)
		}
		if time.Now().After(deadline) {
			t.Fatalf("job %s did not finish: %#v", id, job)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestLocalBackendCustomDirectory(t *testing.T) {
	srv, root := newLocalDirTestServer(t)
	custom := filepath.Join(filepath.Dir(root), "custom-blobs")
	code, id := createLocalDirBackend(t, srv, "custom", custom)
	if code != http.StatusCreated || id == "" {
		t.Fatalf("create custom local backend status=%d id=%q", code, id)
	}
	if info, err := os.Stat(custom); err != nil || !info.IsDir() {
		t.Fatalf("custom local dir was not created: %v", err)
	}
	if code := activateLocalDirBackend(t, srv, id); code != http.StatusOK {
		t.Fatalf("activate custom local backend status=%d", code)
	}
	if srv.cfg.StorageLocalDir != custom {
		t.Fatalf("StorageLocalDir=%q, want %q", srv.cfg.StorageLocalDir, custom)
	}
	local, ok := srv.blobs.(*localBackend)
	if !ok || local.dir != custom {
		t.Fatalf("active local backend root = %#v", srv.blobs)
	}

	// The public API must expose both the configured path and the effective
	// fallback path for the default local backend.
	rows, err := srv.store.storageBackendRows()
	if err != nil {
		t.Fatal(err)
	}
	foundDefault := false
	for _, row := range rows {
		item, err := srv.storageBackendPublic(row, row.ID == srv.activeBackendID)
		if err != nil {
			t.Fatal(err)
		}
		config, _ := item["config"].(map[string]any)
		if row.ID == id {
			if config["localDir"] != custom || config["localDirEffective"] != custom {
				t.Fatalf("custom backend public config=%#v", config)
			}
		} else if row.Kind == "local" && config["localDir"] == "" {
			foundDefault = true
			if config["localDirEffective"] != root {
				t.Fatalf("default local effective dir=%v, want %s", config["localDirEffective"], root)
			}
		}
	}
	if !foundDefault {
		t.Fatal("default local backend was not found")
	}

	// Relative paths and paths overlapping another local backend are rejected.
	if code, _ := createLocalDirBackend(t, srv, "relative", "relative-blobs"); code != http.StatusBadRequest {
		t.Fatalf("relative local dir status=%d, want 400", code)
	}
	if code, _ := createLocalDirBackend(t, srv, "duplicate", custom); code != http.StatusConflict {
		t.Fatalf("duplicate local dir status=%d, want 409", code)
	}
	if code, _ := createLocalDirBackend(t, srv, "root", root); code != http.StatusConflict {
		t.Fatalf("usersRoot as local dir status=%d, want 409", code)
	}
}

func TestLocalBackendDirectoryImmutableWithBlobs(t *testing.T) {
	srv, root := newLocalDirTestServer(t)
	custom := filepath.Join(filepath.Dir(root), "custom-blobs")
	code, id := createLocalDirBackend(t, srv, "custom", custom)
	if code != http.StatusCreated || id == "" {
		t.Fatalf("create status=%d id=%q", code, id)
	}
	if code := activateLocalDirBackend(t, srv, id); code != http.StatusOK {
		t.Fatalf("activate status=%d", code)
	}
	res, err := srv.store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "local-dir-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	data := []byte("local dir blob")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	path := filepath.Join(custom, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_local_dir", uid, sha, len(data), "book.epub", "book", time.Now().UnixMilli(), id); err != nil {
		t.Fatal(err)
	}
	next := filepath.Join(filepath.Dir(root), "other-blobs")
	payload, _ := json.Marshal(map[string]any{
		"kind": "local", "name": "custom",
		"config": map[string]any{"localDir": next},
	})
	r := httptest.NewRequest(http.MethodPatch, "/api/admin/storage/backends/"+id, bytes.NewReader(payload))
	w := httptest.NewRecorder()
	srv.handleStorageBackendByID(w, r)
	if w.Code != http.StatusConflict {
		t.Fatalf("change local dir with blobs status=%d, want 409: %s", w.Code, w.Body.String())
	}
	row, err := srv.store.storageBackendRow(id)
	if err != nil || row == nil {
		t.Fatalf("read backend: %v", err)
	}
	cfg, err := decryptStorageConfig(srv.configKey, row.ConfigEnc)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LocalDir != custom {
		t.Fatalf("localDir changed to %q, want %q", cfg.LocalDir, custom)
	}
}

func TestLocalBackendCustomDirMigration(t *testing.T) {
	srv, root := newLocalDirTestServer(t)
	res, err := srv.store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "local-dir-migrate", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	data := []byte("migration to custom local dir")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	oldPath := filepath.Join(root, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(oldPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_local_dir_migrate", uid, sha, len(data), "book.epub", "book", time.Now().UnixMilli(), srv.activeBackendID); err != nil {
		t.Fatal(err)
	}
	custom := filepath.Join(filepath.Dir(root), "migrated-blobs")
	code, id := createLocalDirBackend(t, srv, "custom", custom)
	if code != http.StatusCreated || id == "" {
		t.Fatalf("create target status=%d id=%q", code, id)
	}
	job, err := srv.startMigrationJob(id)
	if err != nil {
		t.Fatal(err)
	}
	waitLocalDirJob(t, srv, job.ID)
	if srv.activeBackendID != id {
		t.Fatalf("active backend=%q, want %q", srv.activeBackendID, id)
	}
	if srv.cfg.StorageLocalDir != custom {
		t.Fatalf("StorageLocalDir=%q, want %q", srv.cfg.StorageLocalDir, custom)
	}
	newPath := filepath.Join(custom, blobKey(uid, "book", sha))
	got, err := os.ReadFile(newPath)
	if err != nil {
		t.Fatalf("migrated blob missing from custom dir: %v", err)
	}
	if string(got) != string(data) {
		t.Fatalf("migrated content=%q", got)
	}
	if _, err := os.Stat(oldPath); err != nil {
		t.Fatalf("old blob should remain for rollback: %v", err)
	}
}

func TestLocalBackendCustomDirIndependentOfUserRootMove(t *testing.T) {
	srv, root := newLocalDirTestServer(t)
	custom := filepath.Join(filepath.Dir(root), "independent-blobs")
	code, id := createLocalDirBackend(t, srv, "custom", custom)
	if code != http.StatusCreated || id == "" {
		t.Fatalf("create custom local backend status=%d id=%q", code, id)
	}
	if code := activateLocalDirBackend(t, srv, id); code != http.StatusOK {
		t.Fatalf("activate custom local backend status=%d", code)
	}
	res, err := srv.store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "local-dir-root-move", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	userDir := filepath.Join(root, strconv.FormatInt(uid, 10))
	progressPath := filepath.Join(userDir, "progress", "progress.json")
	if err := os.MkdirAll(filepath.Dir(progressPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(progressPath, []byte("metadata"), 0o644); err != nil {
		t.Fatal(err)
	}
	data := []byte("external local blob")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	blobPath := filepath.Join(custom, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(blobPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blobPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_local_dir_root_move", uid, sha, len(data), "book.epub", "book", time.Now().UnixMilli(), id); err != nil {
		t.Fatal(err)
	}
	newRoot := filepath.Join(filepath.Dir(root), "moved-users")
	job, err := srv.startMoveRootJob(newRoot)
	if err != nil {
		t.Fatal(err)
	}
	waitLocalDirJob(t, srv, job.ID)
	if srv.files.Root() != newRoot {
		t.Fatalf("users root=%q, want %q", srv.files.Root(), newRoot)
	}
	if _, err := os.Stat(filepath.Join(newRoot, strconv.FormatInt(uid, 10), "progress", "progress.json")); err != nil {
		t.Fatalf("metadata was not moved: %v", err)
	}
	if got, err := os.ReadFile(blobPath); err != nil || string(got) != string(data) {
		t.Fatalf("custom local blob changed/moved: %q err=%v", got, err)
	}
	if srv.cfg.StorageLocalDir != custom {
		t.Fatalf("StorageLocalDir=%q after user root move, want %q", srv.cfg.StorageLocalDir, custom)
	}
	local, ok := srv.blobs.(*localBackend)
	if !ok || local.dir != custom {
		t.Fatalf("active local backend changed after user root move: %#v", srv.blobs)
	}
}
