package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFontUploadRejectsOver30MB(t *testing.T) {
	srv, u := newSyncTestServer(t)
	r := httptest.NewRequest(http.MethodPost, "/api/blobs?kind=font&name=large.ttf", strings.NewReader("x"))
	r.ContentLength = maxFontUploadBytes + 1
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	srv.handleBlobUpload(w, r)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized font status=%d, want 413: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "30MB") {
		t.Fatalf("oversized font response should explain the 30MB limit: %s", w.Body.String())
	}
}
