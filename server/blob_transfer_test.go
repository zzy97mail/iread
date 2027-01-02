package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

func TestBlobDownloadTicketDirectAndProxyPolicy(t *testing.T) {
	backend := &rangeTestBackend{data: []byte("0123456789")}
	srv, u, _ := newReadTestServer(t, backend, 0)
	now := time.Now().UnixMilli()
	if err := srv.store.insertStorageBackend(storageBackendRow{
		ID: "be_s3", Kind: "s3", Name: "s3", AccessMode: "direct", PresignEnabled: true, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.data.Exec(`UPDATE blobs SET backend_id='be_s3' WHERE id='b_read'`); err != nil {
		t.Fatal(err)
	}
	client, err := minio.New("127.0.0.1:9000", &minio.Options{Creds: credentials.NewStaticV4("access", "secret", ""), Secure: false, Region: "us-east-1"})
	if err != nil {
		t.Fatal(err)
	}
	srv.blobPool = map[string]BlobBackend{"be_s3": &s3Backend{client: client, bucket: "books"}}

	ticketCall := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/blobs/b_read/download-ticket", nil)
		r = r.WithContext(withUser(r.Context(), u))
		w := httptest.NewRecorder()
		srv.handleBlobByID(w, r)
		return w
	}
	direct := ticketCall()
	if direct.Code != http.StatusOK || direct.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("direct ticket = %d headers=%#v body=%s", direct.Code, direct.Header(), direct.Body)
	}
	var payload map[string]any
	if err := json.Unmarshal(direct.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["transfer"] != "direct" || payload["method"] != "GET" || payload["range"] != true {
		t.Fatalf("direct payload = %#v", payload)
	}
	url, _ := payload["url"].(string)
	if !strings.Contains(url, "X-Amz-") || !strings.Contains(url, "books/") {
		t.Fatalf("presigned URL = %q", url)
	}
	if int64(payload["expiresAt"].(float64)) <= now {
		t.Fatalf("ticket expiry = %#v", payload["expiresAt"])
	}
	// The signed query string must not enter audit details.
	var leaked int
	_ = srv.store.db.QueryRow(`SELECT COUNT(*) FROM audit WHERE detail LIKE '%X-Amz-%'`).Scan(&leaked)
	if leaked != 0 {
		t.Fatal("presigned query string leaked into audit")
	}

	// Disabling presign keeps the same S3 backend on the proxy path.
	if _, err := srv.store.db.Exec(`UPDATE storage_backends SET presign_enabled=0 WHERE id='be_s3'`); err != nil {
		t.Fatal(err)
	}
	proxy := ticketCall()
	var fallback map[string]any
	if err := json.Unmarshal(proxy.Body.Bytes(), &fallback); err != nil {
		t.Fatal(err)
	}
	if proxy.Code != http.StatusOK || fallback["transfer"] != "proxy" || fallback["url"] != "" || fallback["range"] != true {
		t.Fatalf("fallback ticket = %d %s", proxy.Code, proxy.Body)
	}

}

func TestBlobDownloadTicketRejectsCrossUser(t *testing.T) {
	backend := &rangeTestBackend{data: []byte("0123456789")}
	srv, _, _ := newReadTestServer(t, backend, 0)
	other := &UserRow{ID: 999, Username: "other", QuotaBytes: 1 << 30}
	r := httptest.NewRequest(http.MethodPost, "/api/blobs/b_read/download-ticket", nil)
	r = r.WithContext(withUser(r.Context(), other))
	w := httptest.NewRecorder()
	srv.handleBlobByID(w, r)
	if w.Code != http.StatusNotFound {
		t.Fatalf("cross-user ticket = %d %s", w.Code, w.Body)
	}
}
