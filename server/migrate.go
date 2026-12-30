package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// migrateLegacyData converts the pre-v0.18 combined SQLite database into:
//   - accounts.sqlite: users/auth/global settings/audit only
//   - users/<id>/...: canonical user files
//
// The old DB and blob directory are kept as a rollback copy. The migration is
// intentionally idempotent enough to retry before accounts.sqlite is finalized.
func (s *Server) migrateLegacyData() error {
	oldPath := filepath.Join(s.cfg.DataDir, "iread.db")
	newPath := s.cfg.DBPath
	if _, err := os.Stat(newPath); err == nil {
		return nil
	}
	if _, err := os.Stat(oldPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if _, err := os.Stat(oldPath); err != nil {
		return err
	}
	legacy, err := sql.Open("sqlite", "file:"+oldPath+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		return err
	}
	defer legacy.Close()
	legacy.SetMaxOpenConns(1)
	// WAL may hold the newest committed account/data rows; flush before copying.
	_, _ = legacy.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)

	userRoot := filepath.Join(s.cfg.DataDir, "users")
	folders := NewUserFolders(userRoot)
	if err := os.MkdirAll(userRoot, 0o755); err != nil {
		return err
	}

	items, err := legacyStoredItems(legacy)
	if err != nil {
		return fmt.Errorf("read legacy items: %w", err)
	}
	changes, err := legacyChanges(legacy)
	if err != nil {
		return fmt.Errorf("read legacy changes: %w", err)
	}
	blobs, err := legacyBlobs(legacy)
	if err != nil {
		return fmt.Errorf("read legacy blobs: %w", err)
	}
	userIDs, err := legacyUserIDs(legacy)
	if err != nil {
		return fmt.Errorf("read legacy users: %w", err)
	}
	for _, uid := range userIDs {
		if err := folders.SaveUser(uid, items[uid], changes[uid], blobs[uid]); err != nil {
			return fmt.Errorf("write user %d files: %w", uid, err)
		}
	}
	_ = legacy.Close()
	// Copy local blob files into the same per-user folder tree.
	for uid, rows := range blobs {
		for _, meta := range rows {
			from := filepath.Join(s.cfg.DataDir, "blobs", "u", strconv.FormatInt(uid, 10), meta.Kind, meta.Sha256)
			to := filepath.Join(userRoot, strconv.FormatInt(uid, 10), meta.Kind+"s", "files", meta.Sha256)
			if err := copyFileIfExists(from, to); err != nil {
				return fmt.Errorf("copy legacy blob %s: %w", from, err)
			}
		}
	}

	tmpAccounts := newPath + ".migrating-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	if err := copyFileIfExists(oldPath, tmpAccounts); err != nil {
		return err
	}
	accounts, err := sql.Open("sqlite", "file:"+tmpAccounts+"?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)")
	if err != nil {
		return err
	}
	accounts.SetMaxOpenConns(1)
	for _, table := range []string{"items", "changes", "blobs"} {
		if _, err := accounts.Exec(`DROP TABLE IF EXISTS ` + table); err != nil {
			accounts.Close()
			_ = os.Remove(tmpAccounts)
			return fmt.Errorf("strip legacy table %s: %w", table, err)
		}
	}
	_, _ = accounts.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	_, _ = accounts.Exec(`PRAGMA journal_mode=DELETE`)
	if err := accounts.Close(); err != nil {
		_ = os.Remove(tmpAccounts)
		return err
	}
	_ = os.Remove(tmpAccounts + "-wal")
	_ = os.Remove(tmpAccounts + "-shm")
	if err := os.Rename(tmpAccounts, newPath); err != nil {
		return err
	}

	// Keep the old database and blob tree as a rollback archive. Files under
	// users/ are already copied, so the old copies can be moved together.
	backupDir := filepath.Join(s.cfg.DataDir, "legacy-v017")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return err
	}
	_ = os.Rename(oldPath, filepath.Join(backupDir, "iread.db"))
	_ = os.Rename(oldPath+"-wal", filepath.Join(backupDir, "iread.db-wal"))
	_ = os.Rename(oldPath+"-shm", filepath.Join(backupDir, "iread.db-shm"))
	_ = os.Rename(filepath.Join(s.cfg.DataDir, "blobs"), filepath.Join(backupDir, "blobs"))
	return nil
}

func legacyUserIDs(db *sql.DB) ([]int64, error) {
	rows, err := db.Query(`SELECT id FROM users ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []int64{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func legacyStoredItems(db *sql.DB) (map[int64][]StoredItem, error) {
	rows, err := db.Query(`SELECT user_id,kind,id,hlc,deleted,data,server_seq,updated_at FROM items ORDER BY user_id,kind,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]StoredItem{}
	for rows.Next() {
		var uid int64
		var item StoredItem
		var data string
		if err := rows.Scan(&uid, &item.Kind, &item.ID, &item.HLC, &item.Deleted, &data, &item.ServerSeq, &item.UpdatedAt); err != nil {
			return nil, err
		}
		item.Data = json.RawMessage(data)
		out[uid] = append(out[uid], item)
	}
	return out, rows.Err()
}

func legacyChanges(db *sql.DB) (map[int64][]SyncChange, error) {
	rows, err := db.Query(`SELECT user_id,seq,kind,id,hlc,deleted,data,updated_at FROM changes ORDER BY seq`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]SyncChange{}
	for rows.Next() {
		var uid int64
		var change SyncChange
		var data string
		if err := rows.Scan(&uid, &change.Seq, &change.Kind, &change.ID, &change.HLC, &change.Deleted, &data, &change.UpdatedAt); err != nil {
			return nil, err
		}
		change.Data = json.RawMessage(data)
		out[uid] = append(out[uid], change)
	}
	return out, rows.Err()
}

func legacyBlobs(db *sql.DB) (map[int64][]BlobMeta, error) {
	rows, err := db.Query(`SELECT user_id,id,name,kind,sha256,size,created_at FROM blobs ORDER BY user_id,created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]BlobMeta{}
	for rows.Next() {
		var uid int64
		var blob BlobMeta
		if err := rows.Scan(&uid, &blob.ID, &blob.Name, &blob.Kind, &blob.Sha256, &blob.Size, &blob.CreatedAt); err != nil {
			return nil, err
		}
		out[uid] = append(out[uid], blob)
	}
	return out, rows.Err()
}

func copyFileIfExists(from, to string) error {
	src, err := os.Open(from)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer src.Close()
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	dst, err := os.CreateTemp(filepath.Dir(to), ".migrate-*")
	if err != nil {
		return err
	}
	tmp := dst.Name()
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		os.Remove(tmp)
		return err
	}
	if err := dst.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, to)
}
