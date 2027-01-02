package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct {
	db   *sql.DB // accounts/auth only
	data *sql.DB // rebuildable in-memory content index
}

func openDB(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	data, err := openContentIndex()
	if err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, data: data}
	if err := s.migrate(); err != nil {
		db.Close()
		data.Close()
		return nil, err
	}
	return s, nil
}

func openContentIndex() (*sql.DB, error) {
	data, err := sql.Open("sqlite", fmt.Sprintf("file:content-%d?mode=memory&cache=shared", time.Now().UnixNano()))
	if err != nil {
		return nil, err
	}
	data.SetMaxOpenConns(1)
	const schema = `
CREATE TABLE IF NOT EXISTS items (
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}',
  server_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, id)
);
CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_user_seq ON changes(user_id, seq);
CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'book',
  created_at INTEGER NOT NULL,
  backend_id TEXT NOT NULL DEFAULT '',
  UNIQUE(user_id, sha256)
);
`
	if _, err := data.Exec(schema); err != nil {
		data.Close()
		return nil, err
	}
	return data, nil
}

func (s *Store) migrate() error {
	const schema = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  quota_bytes INTEGER NOT NULL DEFAULT 10737418240,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, device_id)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS storage_backends (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  config_enc TEXT NOT NULL DEFAULT '',
  access_mode TEXT NOT NULL DEFAULT 'proxy',
  presign_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS storage_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  bytes_total INTEGER NOT NULL DEFAULT 0,
  bytes_done INTEGER NOT NULL DEFAULT 0,
  cursor TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  received INTEGER NOT NULL DEFAULT 0,
  chunk_size INTEGER NOT NULL,
  backend_id TEXT NOT NULL DEFAULT '',
  temp_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  completed_blob_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_user_status ON upload_sessions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_resume ON upload_sessions(user_id, kind, sha256, size, status);
CREATE TABLE IF NOT EXISTS blob_backend_copies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blob_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  source_backend_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  target_backend_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  migration_job_id TEXT NOT NULL DEFAULT '',
  migrated_at INTEGER NOT NULL,
  cleanup_after INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT NOT NULL DEFAULT '',
  cleaned_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_blob_backend_copies_source ON blob_backend_copies(source_backend_id, state, cleanup_after);
CREATE INDEX IF NOT EXISTS idx_blob_backend_copies_blob ON blob_backend_copies(blob_id, source_backend_id, source_key);
`
	if _, err := s.db.Exec(schema); err != nil {
		return err
	}
	// Additive migrations for installations created before the access policy
	// columns existed. Existing rows must default to proxy/off.
	_, _ = s.db.Exec(`ALTER TABLE storage_backends ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'proxy'`)
	_, _ = s.db.Exec(`ALTER TABLE storage_backends ADD COLUMN presign_enabled INTEGER NOT NULL DEFAULT 0`)
	// stamp schema version
	_, _ = s.db.Exec(`INSERT INTO settings(key,value) VALUES('schema_version','1') ON CONFLICT(key) DO NOTHING`)
	return nil
}

func (s *Store) getSetting(key, def string) string {
	var v string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key=?`, key).Scan(&v)
	if err != nil {
		return def
	}
	return v
}

func (s *Store) setSetting(key, val string) error {
	_, err := s.db.Exec(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, val)
	return err
}

func (s *Store) audit(userID *int64, username, action, detail string) {
	var uid any
	if userID != nil {
		uid = *userID
	}
	_, _ = s.db.Exec(`INSERT INTO audit(at,user_id,username,action,detail) VALUES(?,?,?,?,?)`,
		time.Now().UnixMilli(), uid, username, action, detail)
}

func (s *Store) userQuotaBytes(uid int64) int64 {
	var q int64
	if err := s.db.QueryRow(`SELECT quota_bytes FROM users WHERE id=?`, uid).Scan(&q); err != nil {
		return 0
	}
	return q
}

func (s *Store) userUsedBytes(uid int64) int64 {
	var used sql.NullInt64
	_ = s.data.QueryRow(`SELECT SUM(size) FROM blobs WHERE user_id=?`, uid).Scan(&used)
	return used.Int64
}

func (s *Store) userCount() (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
	return n, err
}

func (s *Store) getUserByUsername(username string) (*UserRow, error) {
	u := &UserRow{}
	err := s.db.QueryRow(`SELECT id, username, pass_hash, is_admin, disabled, quota_bytes, must_change_password, created_at, last_seen_at FROM users WHERE username=?`, username).
		Scan(&u.ID, &u.Username, &u.PassHash, &u.IsAdmin, &u.Disabled, &u.QuotaBytes, &u.MustChangePassword, &u.CreatedAt, &u.LastSeenAt)
	if err != nil {
		return nil, err
	}
	return u, nil
}

type UserRow struct {
	ID                 int64  `json:"id"`
	Username           string `json:"username"`
	PassHash           string `json:"-"`
	IsAdmin            bool   `json:"isAdmin"`
	Disabled           bool   `json:"disabled"`
	QuotaBytes         int64  `json:"quotaBytes"`
	MustChangePassword bool   `json:"mustChangePassword"`
	CreatedAt          int64  `json:"createdAt"`
	LastSeenAt         int64  `json:"lastSeenAt"`
}

type DeviceRow struct {
	DeviceID   string `json:"deviceId"`
	Name       string `json:"name"`
	Platform   string `json:"platform"`
	LastSeenAt int64  `json:"lastSeenAt"`
}

func (s *Store) setItemsTx(userID int64, changes []SyncChange) (applied []SyncChange, rejected []RejectedChange, seqs map[string]int64, err error) {
	tx, err := s.data.Begin()
	if err != nil {
		return nil, nil, nil, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	seqs = map[string]int64{}
	now := time.Now().UnixMilli()
	for _, c := range changes {
		if c.Kind == "" || c.ID == "" || c.HLC == "" {
			rejected = append(rejected, RejectedChange{Kind: c.Kind, ID: c.ID, Reason: "invalid"})
			continue
		}
		var curHLC string
		err := tx.QueryRow(`SELECT hlc FROM items WHERE user_id=? AND kind=? AND id=?`, userID, c.Kind, c.ID).Scan(&curHLC)
		exists := err == nil
		if err != nil && err != sql.ErrNoRows {
			return nil, nil, nil, err
		}
		if exists && curHLC >= c.HLC {
			// stale: reject and send the server's copy back so the client converges
			var serverHLC, serverData string
			var serverDeleted int
			var serverSeq int64
			_ = tx.QueryRow(`SELECT hlc, deleted, data, server_seq FROM items WHERE user_id=? AND kind=? AND id=?`, userID, c.Kind, c.ID).
				Scan(&serverHLC, &serverDeleted, &serverData, &serverSeq)
			rejected = append(rejected, RejectedChange{
				Kind: c.Kind, ID: c.ID, Reason: "stale", HLC: serverHLC, Deleted: serverDeleted == 1, Data: json.RawMessage(serverData),
			})
			continue
		}
		data := string(c.Data)
		if data == "" {
			data = "{}"
		}
		if _, err = tx.Exec(`INSERT INTO changes(user_id,kind,id,hlc,deleted,data,updated_at) VALUES(?,?,?,?,?,?,?)`,
			userID, c.Kind, c.ID, c.HLC, c.Deleted, data, now); err != nil {
			return nil, nil, nil, err
		}
		var seq int64
		if err = tx.QueryRow(`SELECT last_insert_rowid()`).Scan(&seq); err != nil {
			return nil, nil, nil, err
		}
		if _, err = tx.Exec(`INSERT INTO items(user_id,kind,id,hlc,deleted,data,server_seq,updated_at) VALUES(?,?,?,?,?,?,?,?)
			ON CONFLICT(user_id,kind,id) DO UPDATE SET hlc=excluded.hlc, deleted=excluded.deleted, data=excluded.data, server_seq=excluded.server_seq, updated_at=excluded.updated_at`,
			userID, c.Kind, c.ID, c.HLC, c.Deleted, data, seq, now); err != nil {
			return nil, nil, nil, err
		}
		c.Seq = seq
		seqs[c.Kind+":"+c.ID] = seq
		applied = append(applied, c)
	}
	if err = tx.Commit(); err != nil {
		return nil, nil, nil, err
	}
	return applied, rejected, seqs, nil
}

func (s *Store) pullChanges(userID int64, since int64, limit int) ([]SyncChange, int64, error) {
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	rows, err := s.data.Query(`SELECT seq, kind, id, hlc, deleted, data, updated_at FROM changes WHERE user_id=? AND seq>? ORDER BY seq ASC LIMIT ?`, userID, since, limit)
	if err != nil {
		return nil, since, err
	}
	defer rows.Close()
	out := []SyncChange{}
	last := since
	for rows.Next() {
		var c SyncChange
		var data string
		if err := rows.Scan(&c.Seq, &c.Kind, &c.ID, &c.HLC, &c.Deleted, &data, &c.UpdatedAt); err != nil {
			return nil, last, err
		}
		c.Data = json.RawMessage(data)
		c.UserID = userID
		last = c.Seq
		out = append(out, c)
	}
	return out, last, rows.Err()
}

func (s *Store) maxSeq() int64 {
	var seq sql.NullInt64
	if err := s.data.QueryRow(`SELECT seq FROM sqlite_sequence WHERE name='changes'`).Scan(&seq); err != nil {
		_ = s.data.QueryRow(`SELECT MAX(seq) FROM changes`).Scan(&seq)
	}
	return seq.Int64
}

func (s *Store) compactedSeq() int64 {
	value, _ := strconv.ParseInt(s.getSetting("sync_compacted_seq", "0"), 10, 64)
	return value
}

// compactChanges removes a contiguous prefix of the change log older than the
// retention window. Clients whose cursor falls before the removed prefix must
// reload the current snapshot instead of reading the change log.
func (s *Store) compactChanges(retentionDays int64) (int64, int64, error) {
	current := s.compactedSeq()
	if retentionDays <= 0 {
		return current, 0, nil
	}
	cutoff := time.Now().Add(-time.Duration(retentionDays) * 24 * time.Hour).UnixMilli()
	tx, err := s.data.Begin()
	if err != nil {
		return current, 0, err
	}
	defer tx.Rollback()
	var cutoffSeq int64
	if err := tx.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM changes WHERE updated_at < ?`, cutoff).Scan(&cutoffSeq); err != nil {
		return current, 0, err
	}
	if cutoffSeq <= 0 || cutoffSeq <= current {
		return current, 0, nil
	}
	result, err := tx.Exec(`DELETE FROM changes WHERE seq <= ?`, cutoffSeq)
	if err != nil {
		return current, 0, err
	}
	if err := tx.Commit(); err != nil {
		return current, 0, err
	}
	if err := s.setSetting("sync_compacted_seq", strconv.FormatInt(cutoffSeq, 10)); err != nil {
		return current, 0, err
	}
	removed, _ := result.RowsAffected()
	return cutoffSeq, removed, nil
}

func (s *Store) snapshotItems(userID int64, afterKind, afterID string, limit int) ([]SyncChange, bool, string, string, error) {
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	rows, err := s.data.Query(`SELECT kind,id,hlc,deleted,data,server_seq,updated_at FROM items
		WHERE user_id=? AND (kind > ? OR (kind = ? AND id > ?))
		ORDER BY kind, id LIMIT ?`, userID, afterKind, afterKind, afterID, limit+1)
	if err != nil {
		return nil, false, "", "", err
	}
	defer rows.Close()
	changes := make([]SyncChange, 0, limit)
	hasMore := false
	lastKind, lastID := "", ""
	for rows.Next() {
		var item SyncChange
		var data string
		var seq int64
		if err := rows.Scan(&item.Kind, &item.ID, &item.HLC, &item.Deleted, &data, &seq, &item.UpdatedAt); err != nil {
			return nil, false, "", "", err
		}
		if len(changes) == limit {
			hasMore = true
			break
		}
		item.Data = json.RawMessage(data)
		item.Seq = seq
		item.UserID = userID
		changes = append(changes, item)
		lastKind, lastID = item.Kind, item.ID
	}
	if err := rows.Err(); err != nil {
		return nil, false, "", "", err
	}
	return changes, hasMore, lastKind, lastID, nil
}

func (s *Store) expireSessions() {
	_, _ = s.db.Exec(`DELETE FROM sessions WHERE expires_at < ?`, time.Now().UnixMilli())
}

func fmtErr(format string, a ...any) string { return fmt.Sprintf(format, a...) }
