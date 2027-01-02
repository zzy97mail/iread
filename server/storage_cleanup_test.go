package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMigrationLedgerAndOldBackendCleanup(t *testing.T) {
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	root := filepath.Join(dir, "users")
	srv := &Server{cfg: &Config{DataDir: dir, StorageBackend: "local"}, store: store, files: NewUserFolders(root)}
	if err := srv.initStorageBackends(root); err != nil {
		t.Fatal(err)
	}
	if err := store.setSetting("old_backend_grace_days", "0"); err != nil {
		t.Fatal(err)
	}
	sourceID := srv.activeBackendID
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "cleanup-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	data := []byte("old backend cleanup content")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	sourcePath := filepath.Join(root, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(sourcePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourcePath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_cleanup", uid, sha, len(data), "cleanup.txt", "book", time.Now().UnixMilli(), sourceID); err != nil {
		t.Fatal(err)
	}
	targetDir := filepath.Join(dir, "target-blobs")
	targetID := "be_cleanup_target"
	enc, err := encryptStorageConfig(srv.configKey, StorageBackendConfig{LocalDir: targetDir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if err := store.insertStorageBackend(storageBackendRow{ID: targetID, Kind: "local", Name: "target", ConfigEnc: enc, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	job, err := srv.startMigrationJob(targetID)
	if err != nil {
		t.Fatal(err)
	}
	if done := waitForStorageJob(t, srv, job.ID); done.State != "done" {
		t.Fatalf("migration = %#v", done)
	}
	var state string
	if err := store.db.QueryRow(`SELECT state FROM blob_backend_copies WHERE blob_id='b_cleanup' AND source_backend_id=?`, sourceID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != oldBackendCopyPending {
		t.Fatalf("ledger state after migration = %q", state)
	}
	report, err := srv.oldBackendCopiesReport(time.Now())
	if err != nil || len(report) != 1 || report[0].EligibleCount != 1 {
		t.Fatalf("report = %#v err=%v", report, err)
	}
	cleanup, err := srv.startCleanupOldBackendJob(sourceID)
	if err != nil {
		t.Fatal(err)
	}
	if done := waitForStorageJob(t, srv, cleanup.ID); done.State != "done" {
		t.Fatalf("cleanup job = %#v", done)
	}
	if _, err := os.Stat(sourcePath); !os.IsNotExist(err) {
		t.Fatalf("old source object still exists: %v", err)
	}
	targetPath := filepath.Join(targetDir, blobKey(uid, "book", sha))
	if _, err := os.Stat(targetPath); err != nil {
		t.Fatalf("target object missing after cleanup: %v", err)
	}
	if err := store.db.QueryRow(`SELECT state FROM blob_backend_copies WHERE blob_id='b_cleanup'`).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != oldBackendCopyCleaned {
		t.Fatalf("ledger state after cleanup = %q", state)
	}
}
