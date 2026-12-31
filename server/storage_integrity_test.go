package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStorageIntegrityReportsMissingAndOrphan(t *testing.T) {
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
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "integrity-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	sha := hex.EncodeToString(sha256.New().Sum(nil))
	if _, err := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`, "b_missing", uid, sha, 4, "missing.txt", "book", time.Now().UnixMilli(), srv.activeBackendID); err != nil {
		t.Fatal(err)
	}
	orphanDir := filepath.Join(root, blobKey(uid, "book", sha))
	_ = orphanDir // expected path is absent; create a separate unreferenced file
	orphan := filepath.Join(root, filepath.FromSlash(blobKey(uid, "book", "orphan"))+".bin")
	if err := os.MkdirAll(filepath.Dir(orphan), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(orphan, []byte("orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	report, err := srv.storageIntegrityReport(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if report.Checked != 1 || report.Missing != 1 || report.Mismatch != 0 {
		t.Fatalf("integrity report = %#v", report)
	}
	if report.OrphanLocal != 1 || report.OrphanLocalBytes != 6 {
		t.Fatalf("orphan report = %#v", report)
	}
}
