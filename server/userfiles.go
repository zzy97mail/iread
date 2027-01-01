package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

type StoredItem struct {
	Kind      string          `json:"kind"`
	ID        string          `json:"id"`
	HLC       string          `json:"hlc"`
	Deleted   bool            `json:"deleted,omitempty"`
	Data      json.RawMessage `json:"data"`
	ServerSeq int64           `json:"serverSeq,omitempty"`
	UpdatedAt int64           `json:"updatedAt,omitempty"`
}

var itemKinds = []string{
	"bookshelf", "font", "session", "progress", "annotation", "bookmark",
	"collection", "setting", "tag", "note", "reading_state", "stats_meta", "device",
}

type UserFolders struct {
	root string
	mu   sync.RWMutex
}

func NewUserFolders(root string) *UserFolders {
	return &UserFolders{root: root}
}

func (f *UserFolders) Root() string {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.root
}

func (f *UserFolders) SetRoot(root string) {
	f.mu.Lock()
	f.root = root
	f.mu.Unlock()
}
func (f *UserFolders) UserDir(uid int64) string {
	f.mu.RLock()
	root := f.root
	f.mu.RUnlock()
	return filepath.Join(root, strconv.FormatInt(uid, 10))
}

func userFolderNames() []string {
	return []string{"books", "fonts", "covers", "records", "progress", "annotations", "bookmarks", "collections", "settings", "goals", "sync", "backups", "cache", "tags", "notes", "statistics", "devices"}
}

func (f *UserFolders) EnsureUser(uid int64) error {
	dir := f.UserDir(uid)
	for _, folder := range userFolderNames() {
		if err := os.MkdirAll(filepath.Join(dir, folder, "files"), 0o755); err != nil {
			return err
		}
	}
	return nil
}

func (f *UserFolders) RemoveUser(uid int64) error {
	return os.RemoveAll(f.UserDir(uid))
}

func itemFile(kind string) string {
	switch kind {
	case "bookshelf":
		return "books/books.json"
	case "font":
		return "fonts/fonts.json"
	case "session":
		return "records/sessions.json"
	case "progress":
		return "progress/progress.json"
	case "reading_state":
		return "progress/reading-state.json"
	case "annotation":
		return "annotations/annotations.json"
	case "bookmark":
		return "bookmarks/bookmarks.json"
	case "collection":
		return "collections/collections.json"
	case "setting":
		return "settings/settings.json"
	case "tag":
		return "tags/tags.json"
	case "note":
		return "notes/notes.json"
	case "stats_meta":
		return "statistics/stats-meta.json"
	case "device":
		return "devices/devices.json"
	default:
		return "other/" + kind + ".json"
	}
}

func atomicWrite(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func (f *UserFolders) LoadUser(uid int64) ([]StoredItem, []SyncChange, []BlobMeta, error) {
	dir := f.UserDir(uid)
	items := []StoredItem{}
	for _, kind := range itemKinds {
		raw, err := os.ReadFile(filepath.Join(dir, itemFile(kind)))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, nil, nil, err
		}
		var rows []struct {
			ID        string          `json:"id"`
			HLC       string          `json:"hlc"`
			Deleted   bool            `json:"deleted"`
			Data      json.RawMessage `json:"data"`
			ServerSeq int64           `json:"serverSeq"`
			UpdatedAt int64           `json:"updatedAt"`
		}
		if err := json.Unmarshal(raw, &rows); err != nil {
			return nil, nil, nil, err
		}
		for _, row := range rows {
			items = append(items, StoredItem{Kind: kind, ID: row.ID, HLC: row.HLC, Deleted: row.Deleted, Data: row.Data, ServerSeq: row.ServerSeq, UpdatedAt: row.UpdatedAt})
		}
	}

	changes := []SyncChange{}
	if file, err := os.Open(filepath.Join(dir, "sync", "changes.ndjson")); err == nil {
		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 1024), 8<<20)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var change SyncChange
			if err := json.Unmarshal([]byte(line), &change); err != nil {
				file.Close()
				return nil, nil, nil, err
			}
			changes = append(changes, change)
		}
		scanErr := scanner.Err()
		file.Close()
		if scanErr != nil {
			return nil, nil, nil, scanErr
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil, err
	}

	blobs := []BlobMeta{}
	for _, kind := range []string{"book", "font"} {
		raw, err := os.ReadFile(filepath.Join(dir, kind+"s", "blobs.json"))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, nil, nil, err
		}
		var rows []BlobMeta
		if err := json.Unmarshal(raw, &rows); err != nil {
			return nil, nil, nil, err
		}
		blobs = append(blobs, rows...)
	}
	return items, changes, blobs, nil
}

func (f *UserFolders) SaveUser(uid int64, items []StoredItem, changes []SyncChange, blobs []BlobMeta) error {
	if err := f.SaveUserItems(uid, items, itemKinds); err != nil {
		return err
	}
	if err := f.WriteUserChanges(uid, changes); err != nil {
		return err
	}
	if err := f.SaveUserBlobs(uid, blobs, []string{"book", "font"}); err != nil {
		return err
	}
	if err := f.WriteBookCovers(uid, items); err != nil {
		return err
	}
	return f.WriteGoals(uid, items)
}

func (f *UserFolders) SaveUserItems(uid int64, items []StoredItem, kinds []string) error {
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	dir := f.UserDir(uid)
	byKind := map[string][]StoredItem{}
	for _, item := range items {
		byKind[item.Kind] = append(byKind[item.Kind], item)
	}
	wanted := map[string]bool{}
	for _, kind := range kinds {
		switch kind {
		case "bookshelf", "font", "session", "progress", "annotation", "bookmark", "collection", "setting", "tag", "note", "reading_state", "stats_meta", "device":
			wanted[kind] = true
		default:
			return fmt.Errorf("unknown item kind %q", kind)
		}
	}
	for _, kind := range itemKinds {
		if !wanted[kind] {
			continue
		}
		rows := byKind[kind]
		if rows == nil {
			rows = []StoredItem{}
		}
		encoded, err := json.MarshalIndent(rows, "", "  ")
		if err != nil {
			return err
		}
		if err := atomicWrite(filepath.Join(dir, itemFile(kind)), encoded); err != nil {
			return err
		}
	}
	return nil
}

func (f *UserFolders) WriteUserChanges(uid int64, changes []SyncChange) error {
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	var log strings.Builder
	for _, change := range changes {
		encoded, err := json.Marshal(change)
		if err != nil {
			return err
		}
		log.Write(encoded)
		log.WriteByte('\n')
	}
	return atomicWrite(filepath.Join(f.UserDir(uid), "sync", "changes.ndjson"), []byte(log.String()))
}

func (f *UserFolders) AppendUserChanges(uid int64, changes []SyncChange) error {
	if len(changes) == 0 {
		return nil
	}
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	var log strings.Builder
	for _, change := range changes {
		encoded, err := json.Marshal(change)
		if err != nil {
			return err
		}
		log.Write(encoded)
		log.WriteByte('\n')
	}
	path := filepath.Join(f.UserDir(uid), "sync", "changes.ndjson")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.WriteString(log.String()); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func (f *UserFolders) SaveUserBlobs(uid int64, blobs []BlobMeta, kinds []string) error {
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	dir := f.UserDir(uid)
	wanted := map[string]bool{}
	for _, kind := range kinds {
		if kind == "book" || kind == "font" {
			wanted[kind] = true
		} else {
			return fmt.Errorf("unknown blob kind %q", kind)
		}
	}
	for _, kind := range []string{"book", "font"} {
		if !wanted[kind] {
			continue
		}
		rows := []BlobMeta{}
		for _, blob := range blobs {
			if blob.Kind == kind {
				rows = append(rows, blob)
			}
		}
		encoded, err := json.MarshalIndent(rows, "", "  ")
		if err != nil {
			return err
		}
		if err := atomicWrite(filepath.Join(dir, kind+"s", "blobs.json"), encoded); err != nil {
			return err
		}
	}
	return nil
}

func (f *UserFolders) WriteBookCovers(uid int64, items []StoredItem) error {
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	dir := f.UserDir(uid)
	for _, item := range items {
		if item.Kind != "bookshelf" {
			continue
		}
		var data struct {
			Cover string `json:"cover"`
		}
		if json.Unmarshal(item.Data, &data) == nil && strings.HasPrefix(data.Cover, "data:image/") {
			if comma := strings.IndexByte(data.Cover, ','); comma > 0 {
				if raw, err := base64.StdEncoding.DecodeString(data.Cover[comma+1:]); err == nil {
					_ = atomicWrite(filepath.Join(dir, "covers", item.ID+".jpg"), raw)
				}
			}
		}
	}
	return nil
}

func (f *UserFolders) WriteGoals(uid int64, items []StoredItem) error {
	if err := f.EnsureUser(uid); err != nil {
		return err
	}
	dir := f.UserDir(uid)
	for _, item := range items {
		if item.Kind != "setting" {
			continue
		}
		var data struct {
			ReadingGoals json.RawMessage `json:"readingGoals"`
		}
		if json.Unmarshal(item.Data, &data) == nil && len(data.ReadingGoals) > 0 && string(data.ReadingGoals) != "null" {
			_ = atomicWrite(filepath.Join(dir, "goals", "goals.json"), data.ReadingGoals)
		}
	}
	return nil
}

func (f *UserFolders) Size(uid int64) int64 {
	var total int64
	_ = filepath.WalkDir(f.UserDir(uid), func(_ string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		if info, err := entry.Info(); err == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}

func (f *UserFolders) FolderSizes(uid int64) map[string]int64 {
	out := map[string]int64{}
	dir := f.UserDir(uid)
	for _, folder := range userFolderNames() {
		var total int64
		_ = filepath.WalkDir(filepath.Join(dir, folder), func(_ string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return nil
			}
			if info, err := entry.Info(); err == nil {
				total += info.Size()
			}
			return nil
		})
		out[folder] = total
	}
	return out
}
