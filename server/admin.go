package main

import (
	"database/sql"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type adminUserRow struct {
	ID                 int64  `json:"id"`
	Username           string `json:"username"`
	IsAdmin            bool   `json:"isAdmin"`
	Disabled           bool   `json:"disabled"`
	QuotaBytes         int64  `json:"quotaBytes"`
	UsedBytes          int64  `json:"usedBytes"`
	MustChangePassword bool   `json:"mustChangePassword"`
	CreatedAt          int64  `json:"createdAt"`
	LastSeenAt         int64  `json:"lastSeenAt"`
	DeviceCount        int    `json:"deviceCount"`
	BookCount          int    `json:"bookCount"`
}

func (s *Server) handleAdminStats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	var users, activeUsers int
	_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
	_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM users WHERE last_seen_at > ?`, time.Now().Add(-7*24*time.Hour).UnixMilli()).Scan(&activeUsers)
	var blobs int
	var size sql.NullInt64
	_ = s.store.data.QueryRow(`SELECT COUNT(*), SUM(size) FROM blobs`).Scan(&blobs, &size)
	var items, annotations int
	_ = s.store.data.QueryRow(`SELECT COUNT(*) FROM items WHERE deleted=0`).Scan(&items)
	_ = s.store.data.QueryRow(`SELECT COUNT(*) FROM items WHERE deleted=0 AND kind='annotation'`).Scan(&annotations)
	var devices int
	_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM devices`).Scan(&devices)
	// uploads in last 14 days via audit
	type daily struct {
		Day    string `json:"day"`
		Upload int    `json:"uploads"`
		Bytes  int64  `json:"bytes"`
	}
	rows, err := s.store.db.Query(`SELECT date(at/1000,'unixepoch','localtime') d, COUNT(*), COALESCE(SUM(CAST(substr(detail, instr(detail,' ')+1) AS INTEGER)),0) FROM audit WHERE action='upload' AND at > ? GROUP BY d ORDER BY d ASC`, time.Now().Add(-14*24*time.Hour).UnixMilli())
	days := []daily{}
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var d daily
			if err := rows.Scan(&d.Day, &d.Upload, &d.Bytes); err == nil {
				days = append(days, d)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"users": users, "activeUsers7d": activeUsers,
		"blobs": blobs, "storageUsed": size.Int64, "devices": devices,
		"items": items, "annotations": annotations,
		"uploads14d": days,
		"serverTime": time.Now().UnixMilli(),
	})
}

func (s *Server) handleAdminUsers(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		// The SQLite pool has a single connection. Never issue nested queries while rows are open.
		rows, err := s.store.db.Query(`SELECT u.id,u.username,u.is_admin,u.disabled,u.quota_bytes,u.must_change_password,u.created_at,u.last_seen_at,
			(SELECT COUNT(*) FROM devices WHERE user_id=u.id)
			FROM users u ORDER BY u.id ASC`)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
			return
		}
		defer rows.Close()
		out := []adminUserRow{}
		for rows.Next() {
			var u adminUserRow
			if err := rows.Scan(&u.ID, &u.Username, &u.IsAdmin, &u.Disabled, &u.QuotaBytes, &u.MustChangePassword, &u.CreatedAt, &u.LastSeenAt, &u.DeviceCount); err != nil {
				writeErr(w, http.StatusInternalServerError, "db_error", "读取用户失败")
				return
			}
			u.UsedBytes = s.userDataBytes(u.ID)
			_ = s.store.data.QueryRow(`SELECT COUNT(*) FROM blobs WHERE user_id=? AND kind='book'`, u.ID).Scan(&u.BookCount)
			out = append(out, u)
		}
		if rows.Err() != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "读取用户失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"users": out})
	case http.MethodPost:
		// create user on behalf of admin
		var req struct {
			Username string `json:"username"`
			Password string `json:"password"`
			QuotaGB  int64  `json:"quotaGB"`
			IsAdmin  bool   `json:"isAdmin"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
			return
		}
		req.Username = strings.TrimSpace(req.Username)
		if err := validateUsername(req.Username); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_username", err.Error())
			return
		}
		password := req.Password
		generated := false
		if password == "" {
			password = randomPassword()
			generated = true
		}
		if err := validatePassword(password); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_password", err.Error())
			return
		}
		hash, err := hashPassword(password)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "hash_failed", "无法创建用户")
			return
		}
		quota := s.defaultQuotaBytes()
		if req.QuotaGB > 0 {
			quota = req.QuotaGB * 1024 * 1024 * 1024
		}
		now := time.Now().UnixMilli()
		res, err := s.store.db.Exec(`INSERT INTO users(username,pass_hash,is_admin,quota_bytes,created_at) VALUES(?,?,?,?,?)`,
			req.Username, hash, req.IsAdmin, quota, now)
		if err != nil {
			writeErr(w, http.StatusConflict, "username_taken", "用户名已存在")
			return
		}
		id, _ := res.LastInsertId()
		admin := userFrom(r)
		s.store.audit(&admin.ID, admin.Username, "admin_create_user", req.Username)
		resp := map[string]any{"id": id, "username": req.Username, "quotaBytes": quota}
		if generated {
			resp["password"] = password
		}
		writeJSON(w, http.StatusCreated, resp)
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleAdminUserByID(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/admin/users/")
	parts := strings.Split(rest, "/")
	id, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "无效的用户 ID")
		return
	}
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	admin := userFrom(r)
	// make sure user exists
	var username string
	var isAdmin bool
	if err := s.store.db.QueryRow(`SELECT username,is_admin FROM users WHERE id=?`, id).Scan(&username, &isAdmin); err != nil {
		writeErr(w, http.StatusNotFound, "not_found", "用户不存在")
		return
	}
	switch {
	case action == "reset-password" && r.Method == http.MethodPost:
		pw := randomPassword()
		hash, err := hashPassword(pw)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "hash_failed", "重置失败")
			return
		}
		_, _ = s.store.db.Exec(`UPDATE users SET pass_hash=?, must_change_password=1 WHERE id=?`, hash, id)
		_, _ = s.store.db.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
		s.store.audit(&admin.ID, admin.Username, "admin_reset_password", username)
		writeJSON(w, http.StatusOK, map[string]any{"password": pw})
	case action == "devices" && r.Method == http.MethodGet:
		rows, err := s.store.db.Query(`SELECT device_id,name,platform,last_seen_at FROM devices WHERE user_id=? ORDER BY last_seen_at DESC`, id)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
			return
		}
		defer rows.Close()
		list := []DeviceRow{}
		for rows.Next() {
			var d DeviceRow
			if err := rows.Scan(&d.DeviceID, &d.Name, &d.Platform, &d.LastSeenAt); err == nil {
				list = append(list, d)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"devices": list})
	case action == "" && r.Method == http.MethodPatch:
		var req struct {
			Disabled *bool  `json:"disabled"`
			IsAdmin  *bool  `json:"isAdmin"`
			QuotaGB  *int64 `json:"quotaGB"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
			return
		}
		if req.Disabled != nil {
			if id == admin.ID && *req.Disabled {
				writeErr(w, http.StatusBadRequest, "self_disable", "不能禁用自己")
				return
			}
			_, _ = s.store.db.Exec(`UPDATE users SET disabled=? WHERE id=?`, *req.Disabled, id)
			if *req.Disabled {
				_, _ = s.store.db.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
			}
		}
		if req.IsAdmin != nil {
			if id == admin.ID && !*req.IsAdmin {
				writeErr(w, http.StatusBadRequest, "self_demote", "不能取消自己的管理员权限")
				return
			}
			_, _ = s.store.db.Exec(`UPDATE users SET is_admin=? WHERE id=?`, *req.IsAdmin, id)
		}
		if req.QuotaGB != nil && *req.QuotaGB > 0 {
			_, _ = s.store.db.Exec(`UPDATE users SET quota_bytes=? WHERE id=?`, *req.QuotaGB*1024*1024*1024, id)
		}
		s.store.audit(&admin.ID, admin.Username, "admin_update_user", username)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case action == "" && r.Method == http.MethodDelete:
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能删除用户")
			return
		}
		if id == admin.ID {
			writeErr(w, http.StatusBadRequest, "self_delete", "不能删除自己")
			return
		}
		// delete blobs from backend for this user
		userLock := s.userContentLock(id)
		userLock.Lock()
		rows, err := s.store.data.Query(`SELECT sha256,kind,backend_id FROM blobs WHERE user_id=?`, id)
		if err == nil {
			for rows.Next() {
				var sha, kind, backendID string
				if rows.Scan(&sha, &kind, &backendID) == nil {
					if key, keyErr := s.storageBlobKeyFor(backendID, id, kind, sha); keyErr == nil {
						if be, beErr := s.blobBackendFor(backendID); beErr == nil {
							_ = be.Delete(r.Context(), key)
						}
					}
				}
			}
			rows.Close()
		}
		_, _ = s.store.db.Exec(`DELETE FROM users WHERE id=?`, id)
		_ = s.store.deleteUserContent(id)
		_ = s.files.RemoveUser(id)
		userLock.Unlock()
		s.store.audit(&admin.ID, admin.Username, "admin_delete_user", username)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		methodNotAllowed(w)
	}
}

func fmtS3Key(uid int64, kind, sha string) string {
	return blobKey(uid, kind, sha)
}

func (s *Server) handleAdminSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"allowRegister":  s.store.getSetting("allow_register", boolStr(s.cfg.AllowRegister)) == "true",
			"defaultQuotaGB": s.cfg.DefaultQuotaGB,
		})
	case http.MethodPatch, http.MethodPost:
		var req struct {
			AllowRegister *bool `json:"allowRegister"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
			return
		}
		if req.AllowRegister != nil {
			if err := s.store.setSetting("allow_register", boolStr(*req.AllowRegister)); err != nil {
				writeErr(w, http.StatusInternalServerError, "db_error", "注册设置保存失败")
				return
			}
			admin := userFrom(r)
			s.store.audit(&admin.ID, admin.Username, "admin_settings", "allow_register="+boolStr(*req.AllowRegister))
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleAdminAudit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.store.db.Query(`SELECT id,at,username,action,detail FROM audit ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, at int64
		var uname, action, detail string
		if err := rows.Scan(&id, &at, &uname, &action, &detail); err == nil {
			out = append(out, map[string]any{"id": id, "at": at, "username": uname, "action": action, "detail": detail})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": out})
}

func (s *Server) handleAdminDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w)
		return
	}
	rows, err := s.store.db.Query(`SELECT d.user_id,u.username,d.device_id,d.name,d.platform,d.last_seen_at FROM devices d JOIN users u ON u.id=d.user_id ORDER BY d.last_seen_at DESC LIMIT 500`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "查询失败")
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var uid int64
		var uname string
		var d DeviceRow
		if err := rows.Scan(&uid, &uname, &d.DeviceID, &d.Name, &d.Platform, &d.LastSeenAt); err == nil {
			out = append(out, map[string]any{"userId": uid, "username": uname, "deviceId": d.DeviceID, "name": d.Name, "platform": d.Platform, "lastSeenAt": d.LastSeenAt})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": out})
}
