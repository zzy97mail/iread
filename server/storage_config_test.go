package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStorageConfigEncryption(t *testing.T) {
	dir := t.TempDir()
	key, err := loadConfigKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg := StorageBackendConfig{WebDAVURL: "https://example.invalid/dav", WebDAVUser: "u", WebDAVPass: "very-secret", S3SecretKey: "also-secret"}
	enc, err := encryptStorageConfig(key, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(enc, "very-secret") || strings.Contains(enc, "also-secret") {
		t.Fatal("encrypted config leaks secret")
	}
	got, err := decryptStorageConfig(key, enc)
	if err != nil {
		t.Fatal(err)
	}
	if got.WebDAVPass != cfg.WebDAVPass || got.S3SecretKey != cfg.S3SecretKey || got.WebDAVURL != cfg.WebDAVURL {
		t.Fatalf("decrypted config = %#v", got)
	}
	info, err := os.Stat(filepath.Join(dir, "config.key"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("config.key mode = %o, want 600", info.Mode().Perm())
	}
}

func TestStorageMigrationUpdatesBlobBackend(t *testing.T) {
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
	sourceID := srv.activeBackendID

	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "migrate-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}

	data := []byte("hello migration")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, blobKey(uid, "book", sha))), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, blobKey(uid, "book", sha)), data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_test", uid, sha, len(data), "test.txt", "book", time.Now().UnixMilli(), sourceID); err != nil {
		t.Fatal(err)
	}

	targetID := "be_target"
	enc, err := encryptStorageConfig(srv.configKey, StorageBackendConfig{})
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
			t.Fatalf("migration failed: %s", current.Error)
		}
		if time.Now().After(deadline) {
			t.Fatalf("migration did not finish: %#v", current)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if srv.activeBackendID != targetID {
		t.Fatalf("active backend = %q, want %q", srv.activeBackendID, targetID)
	}
	var backendID string
	if err := store.data.QueryRow(`SELECT backend_id FROM blobs WHERE id='b_test'`).Scan(&backendID); err != nil {
		t.Fatal(err)
	}
	if backendID != targetID {
		t.Fatalf("blob backend = %q, want %q", backendID, targetID)
	}
	key, err := srv.storageBlobKeyFor(targetID, uid, "book", sha)
	if err != nil {
		t.Fatal(err)
	}
	be, err := srv.blobBackendFor(targetID)
	if err != nil {
		t.Fatal(err)
	}
	rc, err := be.Open(t.Context(), key)
	if err != nil {
		t.Fatal(err)
	}
	defer rc.Close()
	buf := make([]byte, len(data))
	if _, err := rc.Read(buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != string(data) {
		t.Fatalf("migrated file changed: %q", buf)
	}
}

func TestStorageMigrationFailureKeepsActive(t *testing.T) {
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
	sourceID := srv.activeBackendID
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "migrate-failure", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if rows, _ := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`, "b_missing", uid, strings.Repeat("a", 64), 5, "missing.epub", "book", time.Now().UnixMilli(), sourceID); rows != nil {
		// intentionally no backing file
	}
	targetID := "be_target_failure"
	enc, err := encryptStorageConfig(srv.configKey, StorageBackendConfig{})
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
	deadline := time.Now().Add(5 * time.Second)
	for {
		current, err := store.storageJob(job.ID)
		if err != nil {
			t.Fatal(err)
		}
		if current != nil && current.State == "failed" {
			break
		}
		if current != nil && current.State == "done" {
			t.Fatal("migration unexpectedly succeeded without a source file")
		}
		if time.Now().After(deadline) {
			t.Fatalf("migration did not fail in time: %#v", current)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if srv.activeBackendID != sourceID {
		t.Fatalf("active backend changed on failure: %q", srv.activeBackendID)
	}
	var backendID string
	if err := store.data.QueryRow(`SELECT backend_id FROM blobs WHERE id='b_missing'`).Scan(&backendID); err != nil {
		t.Fatal(err)
	}
	if backendID != sourceID {
		t.Fatalf("blob backend changed on failure: %q", backendID)
	}
}

func TestStorageBackendAccessPolicyValidation(t *testing.T) {
	if err := validateBackendAccess("local", "direct", false); err == nil {
		t.Fatal("local direct should be rejected")
	}
	if err := validateBackendAccess("webdav", "proxy", true); err == nil {
		t.Fatal("webdav presign should be rejected")
	}
	if err := validateBackendAccess("s3", "proxy", true); err == nil {
		t.Fatal("s3 presign without direct should be rejected")
	}
	if err := validateBackendAccess("s3", "direct", true); err != nil {
		t.Fatalf("s3 direct+presign: %v", err)
	}
	if normalizeAccessMode("direct") != "direct" || normalizeAccessMode("") != "proxy" {
		t.Fatal("access mode normalization changed")
	}
}
