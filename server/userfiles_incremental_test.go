package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSyncPushPersistsOnlyChangedKindsAndAppendsLog(t *testing.T) {
	srv, u := newSyncTestServer(t)
	initial := make([]SyncChange, 0, 202)
	for i := 0; i < 200; i++ {
		initial = append(initial, SyncChange{
			Kind: "bookshelf", ID: fmt.Sprintf("book-%03d", i), HLC: fmt.Sprintf("0000000000001-%03d", i),
			Data: json.RawMessage(fmt.Sprintf(`{"title":"Book %03d"}`, i)),
		})
	}
	initial = append(initial,
		SyncChange{Kind: "progress", ID: "book-000", HLC: "0000000000001-a", Data: json.RawMessage(`{"fraction":0.1}`)},
		SyncChange{Kind: "setting", ID: "reader", HLC: "0000000000001-b", Data: json.RawMessage(`{"readingGoals":{"dailyMinutes":10}}`)},
	)
	first := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": initial})
	if first.Code != http.StatusOK {
		t.Fatalf("initial push status=%d: %s", first.Code, first.Body)
	}
	userDir := srv.files.UserDir(u.ID)
	booksPath := filepath.Join(userDir, "books", "books.json")
	progressPath := filepath.Join(userDir, "progress", "progress.json")
	logPath := filepath.Join(userDir, "sync", "changes.ndjson")
	for _, path := range []string{booksPath, progressPath, logPath} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected persisted file %s: %v", path, err)
		}
	}
	booksBefore, err := os.Stat(booksPath)
	if err != nil {
		t.Fatal(err)
	}
	progressBefore, err := os.Stat(progressPath)
	if err != nil {
		t.Fatal(err)
	}
	logBefore, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(25 * time.Millisecond)

	next := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{
		{Kind: "progress", ID: "book-000", HLC: "0000000000002-a", Data: json.RawMessage(`{"fraction":0.2}`)},
	}})
	if next.Code != http.StatusOK {
		t.Fatalf("incremental push status=%d: %s", next.Code, next.Body)
	}
	booksAfter, err := os.Stat(booksPath)
	if err != nil {
		t.Fatal(err)
	}
	if !booksAfter.ModTime().Equal(booksBefore.ModTime()) {
		t.Fatalf("books.json was rewritten by a progress-only change: before=%s after=%s", booksBefore.ModTime(), booksAfter.ModTime())
	}
	progressAfter, err := os.Stat(progressPath)
	if err != nil {
		t.Fatal(err)
	}
	if !progressAfter.ModTime().After(progressBefore.ModTime()) {
		t.Fatalf("progress.json was not rewritten: before=%s after=%s", progressBefore.ModTime(), progressAfter.ModTime())
	}
	logAfter, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(logAfter), string(logBefore)) {
		t.Fatal("changes.ndjson was rewritten instead of appended")
	}
	if len(logAfter) <= len(logBefore) {
		t.Fatal("changes.ndjson did not grow")
	}
	loadedItems, loadedChanges, _, err := srv.files.LoadUser(u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loadedChanges) != len(initial)+1 {
		t.Fatalf("load changes=%d, want %d", len(loadedChanges), len(initial)+1)
	}
	for _, change := range loadedChanges {
		if change.Seq <= 0 {
			t.Fatalf("appended change has no sequence: %#v", change)
		}
	}
	found := false
	for _, item := range loadedItems {
		if item.Kind == "progress" && item.ID == "book-000" {
			var data struct {
				Fraction float64 `json:"fraction"`
			}
			if json.Unmarshal(item.Data, &data) == nil && data.Fraction == 0.2 {
				found = true
			}
		}
	}
	if !found {
		t.Fatal("updated progress not present after file reload")
	}

	// A stale retry must not write any user files.
	stale := syncRequest(t, srv, u, http.MethodPost, "/api/sync/push", map[string]any{"changes": []SyncChange{
		{Kind: "progress", ID: "book-000", HLC: "0000000000001-a", Data: json.RawMessage(`{"fraction":0.05}`)},
	}})
	if stale.Code != http.StatusOK {
		t.Fatalf("stale push status=%d: %s", stale.Code, stale.Body)
	}
	staleLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(staleLog) != string(logAfter) {
		t.Fatal("stale push changed changes.ndjson")
	}
}

func TestIncrementalBlobPersistenceWritesOnlyRequestedKind(t *testing.T) {
	srv, u := newSyncTestServer(t)
	if _, err := srv.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_book", u.ID, strings.Repeat("a", 64), 3, "a.epub", "book", time.Now().UnixMilli(), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.data.Exec(`INSERT INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
		"b_font", u.ID, strings.Repeat("b", 64), 4, "b.ttf", "font", time.Now().UnixMilli(), ""); err != nil {
		t.Fatal(err)
	}
	if err := srv.files.SaveUserBlobs(u.ID, []BlobMeta{}, []string{"book", "font"}); err != nil {
		t.Fatal(err)
	}
	if err := srv.persistUserBlobs(u.ID, []string{"font"}); err != nil {
		t.Fatal(err)
	}
	bookPath := filepath.Join(srv.files.UserDir(u.ID), "books", "blobs.json")
	fontPath := filepath.Join(srv.files.UserDir(u.ID), "fonts", "blobs.json")
	var books, fonts []BlobMeta
	raw, err := os.ReadFile(bookPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &books); err != nil {
		t.Fatal(err)
	}
	rawFont, err := os.ReadFile(fontPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(rawFont, &fonts); err != nil {
		t.Fatal(err)
	}
	if len(books) != 0 || len(fonts) != 1 || fonts[0].ID != "b_font" {
		t.Fatalf("incremental blob persist wrote wrong kinds: books=%#v fonts=%#v", books, fonts)
	}
}
