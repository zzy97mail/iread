package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newSyncTestServer(t *testing.T) (*Server, *UserRow) {
	t.Helper()
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	result, err := store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "sync-test", "", 1<<20, 1)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	files := NewUserFolders(filepath.Join(dir, "users"))
	if err := files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	srv := &Server{cfg: &Config{DataDir: dir}, store: store, files: files, blobs: &localBackend{dir: filepath.Join(dir, "users")}}
	return srv, &UserRow{ID: uid, Username: "sync-test", QuotaBytes: 1 << 20}
}

func syncRequest(t *testing.T, srv *Server, u *UserRow, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var data []byte
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	if strings.HasPrefix(path, "/api/sync/push") {
		srv.handleSyncPush(w, r)
	} else if strings.HasPrefix(path, "/api/sync/snapshot") {
		srv.handleSyncSnapshot(w, r)
	} else {
		srv.handleSyncPull(w, r)
	}
	return w
}

func TestSyncPushRetryAndHLCConflict(t *testing.T) {
	srv, u := newSyncTestServer(t)
	change := SyncChange{Kind: "progress", ID: "book-1", HLC: "0000000000001-a", Data: json.RawMessage(`{"position":10}`)}
	first := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{change}})
	if first.Code != http.StatusOK {
		t.Fatalf("first push status = %d, want 200: %s", first.Code, first.Body)
	}
	var firstResp struct {
		Applied int   `json:"applied"`
		Seq     int64 `json:"seq"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &firstResp); err != nil {
		t.Fatal(err)
	}
	if firstResp.Applied != 1 || firstResp.Seq == 0 {
		t.Fatalf("first push = %+v, want one applied item and sequence", firstResp)
	}

	// A transport retry with the same HLC is rejected as stale and returns the
	// canonical stored value, so the client can converge without duplicating it.
	retry := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{change}})
	var retryResp struct {
		Applied  int              `json:"applied"`
		Rejected []RejectedChange `json:"rejected"`
	}
	if err := json.Unmarshal(retry.Body.Bytes(), &retryResp); err != nil {
		t.Fatal(err)
	}
	if retryResp.Applied != 0 || len(retryResp.Rejected) != 1 || retryResp.Rejected[0].Reason != "stale" || string(retryResp.Rejected[0].Data) != `{"position":10}` {
		t.Fatalf("retry response = %+v, want one stale rejection with canonical data", retryResp)
	}

	older := change
	older.HLC = "0000000000000-z"
	older.Data = json.RawMessage(`{"position":2}`)
	stale := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{older}})
	var staleResp struct {
		Rejected []RejectedChange `json:"rejected"`
	}
	if err := json.Unmarshal(stale.Body.Bytes(), &staleResp); err != nil {
		t.Fatal(err)
	}
	if len(staleResp.Rejected) != 1 || staleResp.Rejected[0].HLC != change.HLC || string(staleResp.Rejected[0].Data) != `{"position":10}` {
		t.Fatalf("older HLC response = %+v, want current server state", staleResp)
	}

	newer := change
	newer.HLC = "0000000000002-a"
	newer.Data = json.RawMessage(`{"position":20}`)
	accepted := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{newer}})
	var acceptedResp struct {
		Applied int `json:"applied"`
	}
	if err := json.Unmarshal(accepted.Body.Bytes(), &acceptedResp); err != nil {
		t.Fatal(err)
	}
	if acceptedResp.Applied != 1 {
		t.Fatalf("newer HLC applied = %d, want 1", acceptedResp.Applied)
	}
}

func TestSyncPullIncrementalFilterAndCursor(t *testing.T) {
	srv, u := newSyncTestServer(t)
	for i, kind := range []string{"progress", "note", "progress"} {
		c := SyncChange{Kind: kind, ID: fmt.Sprintf("item-%d", i), HLC: fmt.Sprintf("%d-node", i+1), Data: json.RawMessage(`{}`)}
		w := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{c}})
		if w.Code != http.StatusOK {
			t.Fatalf("push %d status = %d", i, w.Code)
		}
	}
	path := "/api/sync/pull?since=0&limit=2&kinds=progress"
	w := syncRequest(t, srv, u, http.MethodGet, path, nil)
	var page struct {
		Seq     int64        `json:"seq"`
		HasMore bool         `json:"hasMore"`
		Changes []SyncChange `json:"changes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Changes) != 1 || page.Changes[0].ID != "item-0" || !page.HasMore || page.Seq <= 0 {
		t.Fatalf("first filtered page = %+v, want first progress and hasMore with advanced cursor", page)
	}
	path = "/api/sync/pull?since=" + url.QueryEscape(fmt.Sprint(page.Seq)) + "&limit=2&kinds=progress"
	w = syncRequest(t, srv, u, http.MethodGet, path, nil)
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Changes) != 1 || page.Changes[0].ID != "item-2" || page.HasMore {
		t.Fatalf("second filtered page = %+v, want final progress item", page)
	}
}

func TestSyncCompactionAndSnapshot(t *testing.T) {
	srv, u := newSyncTestServer(t)
	changes := []SyncChange{
		{Kind: "progress", ID: "old-1", HLC: "1-a", Data: json.RawMessage(`{"position":1}`)},
		{Kind: "annotation", ID: "old-2", HLC: "2-a", Data: json.RawMessage(`{"text":"old"}`), Deleted: true},
		{Kind: "progress", ID: "new-1", HLC: "3-a", Data: json.RawMessage(`{"position":3}`)},
		{Kind: "bookshelf", ID: "new-2", HLC: "4-a", Data: json.RawMessage(`{"title":"new"}`)},
	}
	for _, change := range changes {
		w := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{change}})
		if w.Code != http.StatusOK {
			t.Fatalf("push %s status = %d: %s", change.ID, w.Code, w.Body)
		}
	}
	old := time.Now().Add(-100 * 24 * time.Hour).UnixMilli()
	if _, err := srv.store.data.Exec(`UPDATE changes SET updated_at=? WHERE id IN ('old-1','old-2')`, old); err != nil {
		t.Fatal(err)
	}
	before := srv.store.maxSeq()
	marker, removed, err := srv.store.compactChanges(90)
	if err != nil {
		t.Fatal(err)
	}
	if marker != 2 || removed != 2 {
		t.Fatalf("compaction marker=%d removed=%d, want marker 2 and 2 removed", marker, removed)
	}
	var remaining int
	if err := srv.store.data.QueryRow(`SELECT COUNT(*) FROM changes`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 2 {
		t.Fatalf("remaining changes = %d, want 2", remaining)
	}
	if got := srv.store.maxSeq(); got != before {
		t.Fatalf("maxSeq after compaction = %d, want durable %d", got, before)
	}

	// A cursor before the removed prefix must reload the snapshot, while the
	// exact compaction boundary can continue with the remaining change log.
	var pull struct {
		Seq              int64        `json:"seq"`
		SnapshotRequired bool         `json:"snapshotRequired"`
		Changes          []SyncChange `json:"changes"`
	}
	w := syncRequest(t, srv, u, http.MethodGet, "/api/sync/pull?since=0&limit=500", nil)
	if err := json.Unmarshal(w.Body.Bytes(), &pull); err != nil {
		t.Fatal(err)
	}
	if !pull.SnapshotRequired || pull.Seq != before || len(pull.Changes) != 0 {
		t.Fatalf("old cursor pull = %+v, want snapshot at durable seq %d", pull, before)
	}
	w = syncRequest(t, srv, u, http.MethodGet, fmt.Sprintf("/api/sync/pull?since=%d&limit=500", marker), nil)
	if err := json.Unmarshal(w.Body.Bytes(), &pull); err != nil {
		t.Fatal(err)
	}
	if pull.SnapshotRequired || len(pull.Changes) != 2 {
		t.Fatalf("boundary pull = %+v, want the two remaining changes", pull)
	}

	// Snapshot is paginated by kind/id and retains tombstones from removed history.
	var snapshot struct {
		Changes  []SyncChange `json:"changes"`
		HasMore  bool         `json:"hasMore"`
		NextKind string       `json:"nextKind"`
		NextID   string       `json:"nextId"`
	}
	path := "/api/sync/snapshot?limit=2"
	first := syncRequest(t, srv, u, http.MethodGet, path, nil)
	if err := json.Unmarshal(first.Body.Bytes(), &snapshot); err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Changes) != 2 || !snapshot.HasMore || snapshot.NextKind == "" || snapshot.NextID == "" {
		t.Fatalf("first snapshot page = %+v, want two items and a cursor", snapshot)
	}
	seen := map[string]SyncChange{}
	for _, change := range snapshot.Changes {
		seen[change.ID] = change
	}
	path = "/api/sync/snapshot?limit=2&afterKind=" + url.QueryEscape(snapshot.NextKind) + "&afterId=" + url.QueryEscape(snapshot.NextID)
	second := syncRequest(t, srv, u, http.MethodGet, path, nil)
	if err := json.Unmarshal(second.Body.Bytes(), &snapshot); err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Changes) != 2 || snapshot.HasMore {
		t.Fatalf("second snapshot page = %+v, want final two items", snapshot)
	}
	for _, change := range snapshot.Changes {
		seen[change.ID] = change
	}
	if len(seen) != 4 || !seen["old-2"].Deleted || seen["old-1"].ID == "" {
		t.Fatalf("snapshot items = %+v, want all four items including tombstone", seen)
	}

	// New changes continue after the durable sequence, never reusing an old seq.
	newer := SyncChange{Kind: "progress", ID: "after-compaction", HLC: "5-a", Data: json.RawMessage(`{"position":5}`)}
	w = syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{newer}})
	if w.Code != http.StatusOK {
		t.Fatalf("push after compaction status = %d: %s", w.Code, w.Body)
	}
	if got := srv.store.maxSeq(); got <= before {
		t.Fatalf("maxSeq after a new change = %d, want greater than %d", got, before)
	}
}

func TestSyncCompactionCanBeDisabled(t *testing.T) {
	srv, u := newSyncTestServer(t)
	change := SyncChange{Kind: "progress", ID: "keep-me", HLC: "1-a", Data: json.RawMessage(`{}`)}
	w := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{change}})
	if w.Code != http.StatusOK {
		t.Fatalf("push status = %d", w.Code)
	}
	if _, err := srv.store.data.Exec(`UPDATE changes SET updated_at=?`, time.Now().Add(-200*24*time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	marker, removed, err := srv.store.compactChanges(0)
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := srv.store.data.QueryRow(`SELECT COUNT(*) FROM changes`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if marker != 0 || removed != 0 || count != 1 {
		t.Fatalf("retention=0 marker=%d removed=%d count=%d, want no compaction", marker, removed, count)
	}
}

func TestBlobQuotaAndOnDemandRangeRead(t *testing.T) {
	srv, u := newSyncTestServer(t)
	u.QuotaBytes = 5
	if _, err := srv.store.db.Exec(`UPDATE users SET quota_bytes=? WHERE id=?`, u.QuotaBytes, u.ID); err != nil {
		t.Fatal(err)
	}
	upload := func(name, data string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/blobs?kind=book&name="+url.QueryEscape(name), strings.NewReader(data))
		r = r.WithContext(withUser(r.Context(), u))
		w := httptest.NewRecorder()
		srv.handleBlobUpload(w, r)
		return w
	}
	tooBig := upload("large.txt", "123456")
	if tooBig.Code != http.StatusInsufficientStorage {
		t.Fatalf("over-quota upload status = %d, want 507", tooBig.Code)
	}
	ok := upload("book.txt", "abcde")
	if ok.Code != http.StatusCreated {
		t.Fatalf("at-quota upload status = %d, want 201: %s", ok.Code, ok.Body)
	}
	var uploaded struct {
		Blob BlobMeta `json:"blob"`
	}
	if err := json.Unmarshal(ok.Body.Bytes(), &uploaded); err != nil {
		t.Fatal(err)
	}
	if used := srv.store.userUsedBytes(u.ID); used != 5 {
		t.Fatalf("used bytes = %d, want 5", used)
	}

	retry := upload("retry.txt", "abcde")
	var replay struct {
		Duplicate bool     `json:"duplicate"`
		Blob      BlobMeta `json:"blob"`
	}
	if err := json.Unmarshal(retry.Body.Bytes(), &replay); err != nil || retry.Code != http.StatusOK || !replay.Duplicate || replay.Blob.ID != uploaded.Blob.ID {
		t.Fatalf("retry at quota: %d %s", retry.Code, retry.Body)
	}
	if more := upload("more.txt", "x"); more.Code != http.StatusInsufficientStorage {
		t.Fatalf("new content at quota: %d", more.Code)
	}
	// Fetching a file is on demand; metadata listing does not include its bytes.
	r := httptest.NewRequest(http.MethodGet, "/api/blobs/"+uploaded.Blob.ID, nil)
	r.Header.Set("Range", "bytes=1-3")
	r = r.WithContext(withUser(r.Context(), u))
	w := httptest.NewRecorder()
	srv.handleBlobByID(w, r)
	if w.Code != http.StatusPartialContent || w.Body.String() != "bcd" {
		t.Fatalf("range response = status %d body %q, want 206 and bcd", w.Code, w.Body.String())
	}
}
