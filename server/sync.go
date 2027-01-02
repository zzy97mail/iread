package main

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type SyncChange struct {
	Seq       int64           `json:"seq,omitempty"`
	Kind      string          `json:"kind"`
	ID        string          `json:"id"`
	HLC       string          `json:"hlc"`
	Deleted   bool            `json:"deleted,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	UpdatedAt int64           `json:"updatedAt,omitempty"`
	UserID    int64           `json:"-"`
}

type RejectedChange struct {
	Kind    string          `json:"kind"`
	ID      string          `json:"id"`
	Reason  string          `json:"reason"`
	HLC     string          `json:"hlc,omitempty"`
	Deleted bool            `json:"deleted,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// allowed kinds (see docs/sync-design.md §2)
var allowedKinds = map[string]bool{
	"progress": true, "annotation": true, "bookmark": true, "note": true,
	"bookshelf": true, "collection": true, "tag": true, "setting": true,
	"session": true, "device": true, "reading_state": true, "stats_meta": true,
	"font": true,
}

func (s *Server) handleSyncPush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	u := userFrom(r)
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	var req struct {
		DeviceID string       `json:"deviceId"`
		Changes  []SyncChange `json:"changes"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
		return
	}
	if len(req.Changes) > 2000 {
		writeErr(w, http.StatusRequestEntityTooLarge, "too_many", "单次最多推送 2000 条变更")
		return
	}
	valid := make([]SyncChange, 0, len(req.Changes))
	rejected := []RejectedChange{}
	for _, c := range req.Changes {
		if !allowedKinds[c.Kind] {
			rejected = append(rejected, RejectedChange{Kind: c.Kind, ID: c.ID, Reason: "unknown_kind"})
			continue
		}
		if len(c.Data) > 4<<20 {
			rejected = append(rejected, RejectedChange{Kind: c.Kind, ID: c.ID, Reason: "too_large"})
			continue
		}
		if len(c.ID) > 256 || len(c.HLC) > 64 {
			rejected = append(rejected, RejectedChange{Kind: c.Kind, ID: c.ID, Reason: "invalid"})
			continue
		}
		valid = append(valid, c)
	}
	lock := s.userContentLock(u.ID)
	lock.Lock()
	defer lock.Unlock()
	applied, stale, seqs, err := s.store.setItemsTx(u.ID, valid)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "同步失败")
		return
	}
	if err := s.persistUserChanges(u.ID, applied); err != nil {
		log.Printf("persist user %d after sync failed: %v", u.ID, err)
		writeErr(w, http.StatusInternalServerError, "io_error", "保存用户数据失败")
		return
	}
	rejected = append(rejected, stale...)
	seq := s.store.maxSeq()
	writeJSON(w, http.StatusOK, map[string]any{
		"seq": seq, "applied": len(applied), "seqs": seqs, "rejected": rejected,
	})
}

func (s *Server) handleSyncPull(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	compacted := s.store.compactedSeq()
	if since < compacted {
		writeJSON(w, http.StatusOK, map[string]any{
			"seq": s.store.maxSeq(), "now": time.Now().UnixMilli(),
			"changes": []SyncChange{}, "hasMore": false, "snapshotRequired": true,
		})
		return
	}
	changes, last, err := s.store.pullChanges(u.ID, since, limit)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "拉取失败")
		return
	}
	// Advance through the unfiltered log even if this page contains no matching records.
	hasMore := len(changes) == limit
	// Filter by requested kinds if provided: kinds=a,b,c
	if kinds := r.URL.Query().Get("kinds"); kinds != "" {
		want := map[string]bool{}
		for _, k := range strings.Split(kinds, ",") {
			want[strings.TrimSpace(k)] = true
		}
		filtered := changes[:0]
		for _, c := range changes {
			if want[c.Kind] {
				filtered = append(filtered, c)
			}
		}
		changes = filtered
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"seq": last, "now": time.Now().UnixMilli(), "changes": changes,
		"hasMore": hasMore, "snapshotRequired": false,
	})
}

func (s *Server) handleSyncSnapshot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	u := userFrom(r)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	changes, hasMore, nextKind, nextID, err := s.store.snapshotItems(u.ID,
		r.URL.Query().Get("afterKind"), r.URL.Query().Get("afterId"), limit)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取同步快照失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"changes": changes, "hasMore": hasMore, "nextKind": nextKind, "nextId": nextID,
	})
}

func (s *Server) handleClientSettings(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	blobMode, presign := s.cfg.DirectMode, s.cfg.PresignEnabled
	if row, err := s.store.storageBackendRow(s.activeBackendID); err == nil && row != nil {
		blobMode = normalizeAccessMode(row.AccessMode)
		presign = row.PresignEnabled
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"server": map[string]any{
				"storage": s.cfg.StorageBackend, "blobMode": blobMode,
				"presign": presign, "maxBookBytes": int64(2) << 30,
			},
			"user": s.authUserJSON(u),
		})
	default:
		methodNotAllowed(w)
	}
}
