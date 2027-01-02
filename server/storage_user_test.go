package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMyStorageDoesNotExposePathsAndIncludesUsage(t *testing.T) {
	backend := &rangeTestBackend{data: []byte("usage")}
	srv, u, _ := newReadTestServer(t, backend, 1<<20)
	r := httptest.NewRequest(http.MethodGet, "/api/me/storage", nil)
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	srv.handleMyStorage(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("my storage status = %d: %s", w.Code, w.Body)
	}
	var payload map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"usersRoot", "userDir", "jobs", "backupBytes", "tempBytes"} {
		if _, exists := payload[forbidden]; exists {
			t.Fatalf("my storage exposes %q: %s", forbidden, w.Body)
		}
	}
	if _, ok := payload["blobUsage"]; !ok {
		t.Fatalf("my storage missing blobUsage: %s", w.Body)
	}
}
