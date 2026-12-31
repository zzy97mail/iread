package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestInstanceBackupRestoreRoundTrip(t *testing.T) {
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "users")
	srv := &Server{cfg: &Config{DataDir: dir, DBPath: filepath.Join(dir, "accounts.sqlite"), StorageBackend: "local"}, store: store, files: NewUserFolders(root)}
	if err := srv.initStorageBackends(root); err != nil {
		t.Fatal(err)
	}
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "restore-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	data := []byte("backup content")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	blobPath := filepath.Join(root, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(blobPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blobPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	item := StoredItem{Kind: "progress", ID: "book-1", HLC: "1-a", Data: json.RawMessage(`{"fraction":0.25}`)}
	blob := BlobMeta{ID: "b_restore", Name: "restore.epub", Kind: "book", Sha256: sha, Size: int64(len(data)), CreatedAt: time.Now().UnixMilli(), BackendID: srv.activeBackendID}
	if err := store.importUserContent(uid, []StoredItem{item}, nil, []BlobMeta{blob}); err != nil {
		t.Fatal(err)
	}
	if err := srv.files.SaveUser(uid, []StoredItem{item}, nil, []BlobMeta{blob}); err != nil {
		t.Fatal(err)
	}
	job, err := srv.startBackupJob()
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		current, err := store.storageJob(job.ID)
		if err != nil {
			t.Fatal(err)
		}
		if current != nil && current.State == "done" {
			break
		}
		if current != nil && current.State == "failed" {
			t.Fatalf("backup failed: %s", current.Error)
		}
		if time.Now().After(deadline) {
			t.Fatalf("backup did not finish: %#v", current)
		}
		time.Sleep(20 * time.Millisecond)
	}
	files, err := srv.backupFiles()
	if err != nil || len(files) == 0 {
		t.Fatalf("backups = %#v err=%v", files, err)
	}
	// Mutate the live instance after the snapshot.
	if _, err := store.db.Exec(`UPDATE users SET username='changed-after-backup' WHERE id=?`, uid); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "after-backup", "", 1<<30, time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.data.Exec(`UPDATE items SET data=? WHERE user_id=? AND id='book-1'`, `{"fraction":0.9}`, uid); err != nil {
		t.Fatal(err)
	}
	result, err := srv.restoreInstance(files[0].Filename)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.store.data.Close(); _ = srv.store.db.Close() })
	var username string
	if err := srv.store.db.QueryRow(`SELECT username FROM users WHERE id=?`, uid).Scan(&username); err != nil {
		t.Fatal(err)
	}
	if username != "restore-test" {
		t.Fatalf("restored username = %q", username)
	}
	var count int
	if err := srv.store.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("restored users = %d, want 1", count)
	}
	var fraction string
	if err := srv.store.data.QueryRow(`SELECT data FROM items WHERE user_id=? AND id='book-1'`, uid).Scan(&fraction); err != nil {
		t.Fatal(err)
	}
	var progress struct {
		Fraction float64 `json:"fraction"`
	}
	if err := json.Unmarshal([]byte(fraction), &progress); err != nil || progress.Fraction != 0.25 {
		t.Fatalf("restored progress = %s", fraction)
	}
	restoredRoot := srv.files.Root()
	if restoredRoot == root {
		t.Fatal("restore did not switch user root")
	}
	restoredFile := filepath.Join(restoredRoot, blobKey(uid, "book", sha))
	got, err := os.ReadFile(restoredFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(data) {
		t.Fatalf("restored blob changed: %q", got)
	}
	if srv.restoreActive.Load() {
		t.Fatal("restore lock remained active")
	}
	if srv.store.maxSeq() < result["syncBase"].(int64) {
		t.Fatalf("max seq %d below restore base %v", srv.store.maxSeq(), result["syncBase"])
	}
	r := httptest.NewRequest(http.MethodGet, "/api/sync/pull?since=0&limit=10", nil)
	r = r.WithContext(withUser(r.Context(), &UserRow{ID: uid, Username: "restore-test"}))
	w := httptest.NewRecorder()
	srv.handleSyncPull(w, r)
	if !strings.Contains(w.Body.String(), `"snapshotRequired":true`) {
		t.Fatalf("sync pull after restore did not require snapshot: %s", w.Body)
	}
}

func TestSyncSequenceKeepsCompactedRestoreEpoch(t *testing.T) {
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.db.Close()
	defer store.data.Close()
	if err := store.setSetting("sync_compacted_seq", "100"); err != nil {
		t.Fatal(err)
	}
	store.syncSequence()
	if got := store.maxSeq(); got < 100 {
		t.Fatalf("max seq after compaction floor = %d, want >= 100", got)
	}
}
