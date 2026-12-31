package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAccountServerExportContainsManifestAndBlob(t *testing.T) {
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
	res, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "export-test", "", 1<<30, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	u := &UserRow{ID: uid, Username: "export-test", QuotaBytes: 1 << 30}
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	data := []byte("export me")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	blobPath := filepath.Join(root, blobKey(uid, "book", sha))
	if err := os.MkdirAll(filepath.Dir(blobPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blobPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`, "b_export", uid, sha, len(data), "book.epub", "book", time.Now().UnixMilli(), srv.activeBackendID); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodGet, "/api/me/export", nil)
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	srv.handleMyExport(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("export status %d: %s", w.Code, w.Body)
	}
	gz, err := gzip.NewReader(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	seen := map[string][]byte{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		seen[h.Name] = raw
	}
	var manifest accountExportManifest
	if err := json.Unmarshal(seen["manifest.json"], &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Format != "iread-account" || manifest.UserID != uid || len(manifest.Blobs) != 1 {
		t.Fatalf("manifest = %#v", manifest)
	}
	if string(seen["blobs/"+itoa(uid)+"/book/"+sha]) != string(data) {
		t.Fatalf("exported blob content missing")
	}
}

func itoa(n int64) string {
	buf := [20]byte{}
	i := len(buf)
	if n == 0 {
		return "0"
	}
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
