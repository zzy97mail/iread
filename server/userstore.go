package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"strconv"
	"sync"
)

func (s *Store) importUserContent(uid int64, items []StoredItem, changes []SyncChange, blobs []BlobMeta) error {
	tx, err := s.data.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, item := range items {
		data := string(item.Data)
		if data == "" {
			data = "{}"
		}
		if _, err := tx.Exec(`INSERT INTO items(user_id,kind,id,hlc,deleted,data,server_seq,updated_at) VALUES(?,?,?,?,?,?,?,?)
			ON CONFLICT(user_id,kind,id) DO UPDATE SET hlc=excluded.hlc, deleted=excluded.deleted, data=excluded.data, server_seq=excluded.server_seq, updated_at=excluded.updated_at`,
			uid, item.Kind, item.ID, item.HLC, item.Deleted, data, item.ServerSeq, item.UpdatedAt); err != nil {
			return err
		}
	}
	for _, change := range changes {
		if change.Seq <= 0 {
			continue
		}
		data := string(change.Data)
		if data == "" {
			data = "{}"
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO changes(seq,user_id,kind,id,hlc,deleted,data,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
			change.Seq, uid, change.Kind, change.ID, change.HLC, change.Deleted, data, change.UpdatedAt); err != nil {
			return err
		}
	}
	for _, blob := range blobs {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO blobs(id,user_id,sha256,size,name,kind,created_at,backend_id) VALUES(?,?,?,?,?,?,?,?)`,
			blob.ID, uid, blob.Sha256, blob.Size, blob.Name, blob.Kind, blob.CreatedAt, blob.BackendID); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return nil
}

func (s *Store) syncSequence() {
	var max sql.NullInt64
	_ = s.data.QueryRow(`SELECT MAX(seq) FROM changes`).Scan(&max)
	base := max.Int64
	if compacted := s.compactedSeq(); compacted > base {
		// A restore raises the sync epoch by bumping sync_compacted_seq. Keep
		// the change sequence at least that high across restarts so clients are
		// not sent into a snapshotRequired loop.
		base = compacted
	}
	if !max.Valid && base <= 0 {
		return
	}
	_, _ = s.data.Exec(`DELETE FROM sqlite_sequence WHERE name='changes'`)
	_, _ = s.data.Exec(`INSERT INTO sqlite_sequence(name,seq) VALUES('changes',?)`, base)
}

func (s *Store) exportUserContent(uid int64) ([]StoredItem, []SyncChange, []BlobMeta, error) {
	items := []StoredItem{}
	rows, err := s.data.Query(`SELECT kind,id,hlc,deleted,data,server_seq,updated_at FROM items WHERE user_id=? ORDER BY kind,id`, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var item StoredItem
		var data string
		if err := rows.Scan(&item.Kind, &item.ID, &item.HLC, &item.Deleted, &data, &item.ServerSeq, &item.UpdatedAt); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		item.Data = json.RawMessage(data)
		items = append(items, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	changes := []SyncChange{}
	rows, err = s.data.Query(`SELECT seq,kind,id,hlc,deleted,data,updated_at FROM changes WHERE user_id=? ORDER BY seq`, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var change SyncChange
		var data string
		if err := rows.Scan(&change.Seq, &change.Kind, &change.ID, &change.HLC, &change.Deleted, &data, &change.UpdatedAt); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		change.Data = json.RawMessage(data)
		changes = append(changes, change)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	blobs := []BlobMeta{}
	rows, err = s.data.Query(`SELECT id,name,kind,sha256,size,created_at,backend_id FROM blobs WHERE user_id=? ORDER BY created_at`, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var blob BlobMeta
		if err := rows.Scan(&blob.ID, &blob.Name, &blob.Kind, &blob.Sha256, &blob.Size, &blob.CreatedAt, &blob.BackendID); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		blobs = append(blobs, blob)
	}
	rows.Close()
	return items, changes, blobs, rows.Err()
}

func (s *Server) userContentLock(uid int64) *sync.Mutex {
	return &s.contentLocks[uint64(uid)%uint64(len(s.contentLocks))]
}

func (s *Server) loadUserContent() error {
	rows, err := s.store.db.Query(`SELECT id FROM users`)
	if err != nil {
		return err
	}
	ids := []int64{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.files.EnsureUser(id); err != nil {
			return err
		}
		items, changes, blobs, err := s.files.LoadUser(id)
		if err != nil {
			return fmt.Errorf("load user %d files: %w", id, err)
		}
		if err := s.store.importUserContent(id, items, changes, blobs); err != nil {
			return err
		}
	}
	// Old blob records predate per-blob backend references. They live on the
	// backend that was active when this release first loaded them.
	res, err := s.store.data.Exec(`UPDATE blobs SET backend_id=? WHERE backend_id=''`, s.activeBackendID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		if err := s.persistAllUsers(); err != nil {
			return err
		}
	}
	s.store.syncSequence()
	return nil
}

func (s *Server) persistUser(uid int64) error {
	items, changes, blobs, err := s.store.exportUserContent(uid)
	if err != nil {
		return err
	}
	return s.files.SaveUser(uid, items, changes, blobs)
}

func (s *Server) persistAllUsers() error {
	rows, err := s.store.db.Query(`SELECT id FROM users`)
	if err != nil {
		return err
	}
	ids := []int64{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.persistUser(id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) userDataBytes(uid int64) int64 {
	if s.files == nil {
		return 0
	}
	return s.files.Size(uid)
}

func blobKey(uid int64, kind, sha string) string {
	folder := "books"
	if kind == "font" {
		folder = "fonts"
	}
	return strconv.FormatInt(uid, 10) + "/" + folder + "/files/" + sha
}

func legacyBlobKey(uid int64, kind, sha string) string {
	return "u/" + strconv.FormatInt(uid, 10) + "/" + kind + "/" + sha
}

func (s *Store) deleteUserContent(uid int64) error {
	if _, err := s.data.Exec(`DELETE FROM items WHERE user_id=?`, uid); err != nil {
		return err
	}
	if _, err := s.data.Exec(`DELETE FROM changes WHERE user_id=?`, uid); err != nil {
		return err
	}
	if _, err := s.data.Exec(`DELETE FROM blobs WHERE user_id=?`, uid); err != nil {
		return err
	}
	return nil
}

// storageBlobKey keeps the legacy default-backend call shape for tests and
// old code. Production code uses storageBlobKeyFor(meta.BackendID, ...).
func (s *Server) storageBlobKey(uid int64, kind, sha string) string {
	key, err := s.storageBlobKeyFor("", uid, kind, sha)
	if err != nil {
		return blobKey(uid, kind, sha)
	}
	return key
}
