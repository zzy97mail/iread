package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	argonTime     = 2
	argonMemory   = 64 * 1024
	argonThreads  = 2
	argonKeyLen   = 32
	sessionTTL    = 30 * 24 * time.Hour
	loginMaxTries = 5
	loginWindow   = 15 * time.Minute
	loginBaseWait = time.Minute
	loginMaxWait  = 15 * time.Minute
)

type loginAttempt struct {
	fails        int
	windowStart  time.Time
	blockedUntil time.Time
	strikes      int
}

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf("argon2id$%d$%d$%d$%s$%s", argonTime, argonMemory, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

func verifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "argon2id" {
		return false
	}
	var t, m uint32
	var p uint8
	if _, err := fmt.Sscanf(parts[1], "%d", &t); err != nil {
		return false
	}
	if _, err := fmt.Sscanf(parts[2], "%d", &m); err != nil {
		return false
	}
	if _, err := fmt.Sscanf(parts[3], "%d", &p); err != nil {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func validateUsername(u string) error {
	u = strings.TrimSpace(u)
	if len([]rune(u)) < 2 || len([]rune(u)) > 32 {
		return errors.New("用户名需为 2–32 个字符")
	}
	for _, r := range u {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || (r >= 0x4e00 && r <= 0x9fff)
		if !ok {
			return errors.New("用户名只能包含中文、字母、数字、下划线和连字符")
		}
	}
	return nil
}

func validatePassword(p string) error {
	if len(p) < 8 {
		return errors.New("密码至少 8 位")
	}
	if len(p) > 256 {
		return errors.New("密码过长")
	}
	return nil
}

func randomToken() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

type AuthUser struct {
	ID                 int64  `json:"id"`
	Username           string `json:"username"`
	IsAdmin            bool   `json:"isAdmin"`
	QuotaBytes         int64  `json:"quotaBytes"`
	UsedBytes          int64  `json:"usedBytes"`
	MustChangePassword bool   `json:"mustChangePassword"`
}

type ctxKey string

const ctxUserKey ctxKey = "user"

func (s *Server) currentUser(r *http.Request) (*UserRow, bool) {
	auth := r.Header.Get("Authorization")
	token := ""
	if strings.HasPrefix(auth, "Bearer ") {
		token = strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if token == "" {
		return nil, false
	}
	var u UserRow
	err := s.store.db.QueryRow(`SELECT u.id,u.username,u.pass_hash,u.is_admin,u.disabled,u.quota_bytes,u.must_change_password,u.created_at,u.last_seen_at
		FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?`, token, time.Now().UnixMilli()).
		Scan(&u.ID, &u.Username, &u.PassHash, &u.IsAdmin, &u.Disabled, &u.QuotaBytes, &u.MustChangePassword, &u.CreatedAt, &u.LastSeenAt)
	if err != nil || u.Disabled {
		return nil, false
	}
	return &u, true
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u, ok := s.currentUser(r)
		if !ok {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "请先登录")
			return
		}
		if u.MustChangePassword && r.URL.Path != "/api/me" && r.URL.Path != "/api/me/password" {
			writeErr(w, http.StatusForbidden, "password_required", "请先修改初始密码")
			return
		}
		r = r.WithContext(withUser(r.Context(), u))
		next(w, r)
	}
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		u := userFrom(r)
		if u == nil || !u.IsAdmin {
			writeErr(w, http.StatusForbidden, "forbidden", "需要管理员权限")
			return
		}
		next(w, r)
	})
}

func userFrom(r *http.Request) *UserRow {
	v := r.Context().Value(ctxUserKey)
	u, _ := v.(*UserRow)
	return u
}

func withUser(ctx context.Context, u *UserRow) context.Context {
	return context.WithValue(ctx, ctxUserKey, u)
}

func (s *Server) createSession(userID int64, device string) (string, error) {
	token := randomToken()
	now := time.Now()
	_, err := s.store.db.Exec(`INSERT INTO sessions(token,user_id,device,created_at,expires_at) VALUES(?,?,?,?,?)`,
		token, userID, device, now.UnixMilli(), now.Add(sessionTTL).UnixMilli())
	return token, err
}

func (s *Server) authUserJSON(u *UserRow) AuthUser {
	return AuthUser{
		ID: u.ID, Username: u.Username, IsAdmin: u.IsAdmin,
		QuotaBytes: u.QuotaBytes, UsedBytes: s.store.userUsedBytes(u.ID),
		MustChangePassword: u.MustChangePassword,
	}
}

type credBody struct {
	Username   string `json:"username"`
	Password   string `json:"password"`
	DeviceName string `json:"deviceName"`
	DeviceID   string `json:"deviceId"`
	Platform   string `json:"platform"`
}

func decodeJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 32<<20))
	return dec.Decode(v)
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.store.getSetting("allow_register", boolStr(s.cfg.AllowRegister)) != "true" {
		writeErr(w, http.StatusForbidden, "registration_disabled", "管理员已关闭注册")
		return
	}
	var req credBody
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	if err := validateUsername(req.Username); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_username", err.Error())
		return
	}
	if err := validatePassword(req.Password); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_password", err.Error())
		return
	}
	hash, err := hashPassword(req.Password)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "hash_failed", "无法创建账号")
		return
	}
	now := time.Now().UnixMilli()
	res, err := s.store.db.Exec(`INSERT INTO users(username,pass_hash,is_admin,quota_bytes,created_at) VALUES(?,?,0,?,?)`,
		req.Username, hash, s.defaultQuotaBytes(), now)
	if err != nil {
		writeErr(w, http.StatusConflict, "username_taken", "用户名已存在")
		return
	}
	id, _ := res.LastInsertId()
	if err := s.files.EnsureUser(id); err != nil {
		writeErr(w, http.StatusInternalServerError, "io_error", "无法创建用户目录")
		return
	}
	s.recordDevice(id, r)
	token, err := s.createSession(id, req.DeviceID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "session_failed", "无法创建会话")
		return
	}
	u, _ := s.store.getUserByUsername(req.Username)
	s.store.audit(&id, req.Username, "register", "")
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "user": s.authUserJSON(u)})
}

func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	var req credBody
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
		return
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	key := strings.ToLower(strings.TrimSpace(req.Username)) + "|" + host
	if wait := s.loginWait(key); wait > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
		writeErr(w, http.StatusTooManyRequests, "too_many_attempts", "尝试过于频繁，请稍后再试")
		return
	}
	u, err := s.store.getUserByUsername(strings.TrimSpace(req.Username))
	if err != nil || !verifyPassword(req.Password, u.PassHash) {
		if wait := s.recordLoginFailure(key); wait > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
			writeErr(w, http.StatusTooManyRequests, "too_many_attempts", "尝试过于频繁，请稍后再试")
			return
		}
		writeErr(w, http.StatusUnauthorized, "bad_credentials", "用户名或密码错误")
		return
	}
	if u.Disabled {
		writeErr(w, http.StatusForbidden, "account_disabled", "账号已被禁用")
		return
	}
	s.clearLoginFailures(key)
	token, err := s.createSession(u.ID, req.DeviceID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "session_failed", "无法创建会话")
		return
	}
	_, _ = s.store.db.Exec(`UPDATE users SET last_seen_at=? WHERE id=?`, time.Now().UnixMilli(), u.ID)
	s.recordDevice(u.ID, r)
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": s.authUserJSON(u)})
}

func (s *Server) recordDevice(userID int64, r *http.Request) {
	name := r.Header.Get("X-Device-Name")
	deviceID := r.Header.Get("X-Device-Id")
	platform := r.Header.Get("X-Device-Platform")
	if deviceID == "" {
		deviceID = "unknown"
	}
	_, _ = s.store.db.Exec(`INSERT INTO devices(user_id,device_id,name,platform,last_seen_at) VALUES(?,?,?,?,?)
		ON CONFLICT(user_id,device_id) DO UPDATE SET name=excluded.name, platform=excluded.platform, last_seen_at=excluded.last_seen_at`,
		userID, deviceID, name, platform, time.Now().UnixMilli())
	_, _ = s.store.db.Exec(`UPDATE users SET last_seen_at=? WHERE id=?`, time.Now().UnixMilli(), userID)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		token := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		_, _ = s.store.db.Exec(`DELETE FROM sessions WHERE token=?`, token)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) loginWait(key string) time.Duration {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	attempt := s.loginTries[key]
	if attempt == nil {
		return 0
	}
	if wait := time.Until(attempt.blockedUntil); wait > 0 {
		return wait
	}
	return 0
}

func (s *Server) recordLoginFailure(key string) time.Duration {
	now := time.Now()
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	if s.loginTries == nil {
		s.loginTries = make(map[string]*loginAttempt)
	}
	attempt := s.loginTries[key]
	if attempt == nil {
		attempt = &loginAttempt{}
		s.loginTries[key] = attempt
	}
	if attempt.windowStart.IsZero() || now.Sub(attempt.windowStart) > loginWindow {
		attempt.fails = 0
		attempt.windowStart = now
	}
	attempt.fails++
	if attempt.fails >= loginMaxTries {
		attempt.strikes++
		if attempt.strikes > 4 {
			attempt.strikes = 4
		}
		wait := loginBaseWait << (attempt.strikes - 1)
		if wait > loginMaxWait {
			wait = loginMaxWait
		}
		attempt.blockedUntil = now.Add(wait)
		attempt.fails = 0
		attempt.windowStart = now
	}
	if len(s.loginTries) > 4096 {
		for k, v := range s.loginTries {
			if now.After(v.blockedUntil) && now.Sub(v.windowStart) > time.Hour {
				delete(s.loginTries, k)
			}
		}
	}
	if wait := time.Until(attempt.blockedUntil); wait > 0 {
		return wait
	}
	return 0
}

func (s *Server) clearLoginFailures(key string) {
	s.loginMu.Lock()
	delete(s.loginTries, key)
	s.loginMu.Unlock()
}

type mySession struct {
	DeviceID   string `json:"deviceId"`
	Name       string `json:"name"`
	Platform   string `json:"platform"`
	LastSeenAt int64  `json:"lastSeenAt"`
	CreatedAt  int64  `json:"createdAt"`
	ExpiresAt  int64  `json:"expiresAt"`
	Sessions   int    `json:"sessions"`
	Current    bool   `json:"current"`
}

func (s *Server) handleMySessions(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	switch r.Method {
	case http.MethodGet:
		rows, err := s.store.db.Query(`SELECT s.device, COALESCE(d.name,''), COALESCE(d.platform,''),
			COALESCE(MAX(d.last_seen_at),0), MAX(s.created_at), MAX(s.expires_at), COUNT(*)
			FROM sessions s LEFT JOIN devices d ON d.user_id=s.user_id AND d.device_id=s.device
			WHERE s.user_id=? AND s.expires_at>? GROUP BY s.device ORDER BY MAX(s.created_at) DESC`, u.ID, time.Now().UnixMilli())
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "无法读取设备列表")
			return
		}
		defer rows.Close()
		current := strings.TrimSpace(r.Header.Get("X-Device-Id"))
		list := make([]mySession, 0)
		for rows.Next() {
			var item mySession
			if err := rows.Scan(&item.DeviceID, &item.Name, &item.Platform, &item.LastSeenAt, &item.CreatedAt, &item.ExpiresAt, &item.Sessions); err != nil {
				writeErr(w, http.StatusInternalServerError, "db_error", "无法读取设备列表")
				return
			}
			item.Current = current != "" && item.DeviceID == current
			list = append(list, item)
		}
		writeJSON(w, http.StatusOK, map[string]any{"sessions": list, "currentDeviceId": current})
	case http.MethodDelete:
		var req struct {
			DeviceID string `json:"deviceId"`
			Others   bool   `json:"others"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
			return
		}
		var result interface{ RowsAffected() (int64, error) }
		var err error
		if req.Others {
			current := strings.TrimSpace(r.Header.Get("X-Device-Id"))
			if current == "" {
				writeErr(w, http.StatusBadRequest, "bad_request", "缺少当前设备标识")
				return
			}
			result, err = s.store.db.Exec(`DELETE FROM sessions WHERE user_id=? AND device<>?`, u.ID, current)
		} else {
			device := strings.TrimSpace(req.DeviceID)
			if device == "" {
				writeErr(w, http.StatusBadRequest, "bad_request", "缺少设备标识")
				return
			}
			result, err = s.store.db.Exec(`DELETE FROM sessions WHERE user_id=? AND device=?`, u.ID, device)
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "无法撤销会话")
			return
		}
		revoked, _ := result.RowsAffected()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "revoked": revoked})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.authUserJSON(u))
	case http.MethodDelete:
		var req struct {
			Password string `json:"password"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
			return
		}
		if !verifyPassword(req.Password, u.PassHash) {
			writeErr(w, http.StatusUnauthorized, "bad_credentials", "密码不正确")
			return
		}
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能注销账号")
			return
		}
		if u.IsAdmin {
			var admins int
			if err := s.store.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_admin=1 AND disabled=0`).Scan(&admins); err != nil {
				writeErr(w, http.StatusInternalServerError, "db_error", "无法检查管理员数量")
				return
			}
			if admins <= 1 {
				writeErr(w, http.StatusBadRequest, "last_admin", "至少需要保留一个可用管理员")
				return
			}
		}
		userLock := s.userContentLock(u.ID)
		userLock.Lock()
		defer userLock.Unlock()
		rows, err := s.store.data.Query(`SELECT sha256, kind, backend_id FROM blobs WHERE user_id=?`, u.ID)
		if err == nil {
			for rows.Next() {
				var sha, kind, backendID string
				if rows.Scan(&sha, &kind, &backendID) == nil {
					if key, keyErr := s.storageBlobKeyFor(backendID, u.ID, kind, sha); keyErr == nil {
						if be, beErr := s.blobBackendFor(backendID); beErr == nil {
							_ = be.Delete(r.Context(), key)
						}
					}
				}
			}
			rows.Close()
		}
		if _, err := s.store.db.Exec(`DELETE FROM users WHERE id=?`, u.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "注销失败")
			return
		}
		_ = s.store.deleteUserContent(u.ID)
		_ = s.files.RemoveUser(u.ID)
		s.store.audit(nil, u.Username, "account_delete", "")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	u := userFrom(r)
	var req struct {
		Current string `json:"current"`
		New     string `json:"new"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
		return
	}
	if !verifyPassword(req.Current, u.PassHash) {
		writeErr(w, http.StatusUnauthorized, "bad_credentials", "当前密码不正确")
		return
	}
	if req.New == req.Current {
		writeErr(w, http.StatusBadRequest, "same_password", "新密码不能与当前密码相同")
		return
	}
	if err := validatePassword(req.New); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_password", err.Error())
		return
	}
	hash, err := hashPassword(req.New)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "hash_failed", "无法修改密码")
		return
	}
	tx, err := s.store.db.Begin()
	if err == nil {
		defer tx.Rollback()
		_, err = tx.Exec(`UPDATE users SET pass_hash=?, must_change_password=0 WHERE id=?`, hash, u.ID)
	}
	if err == nil {
		_, err = tx.Exec(`DELETE FROM sessions WHERE user_id=?`, u.ID)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "无法修改密码")
		return
	}
	s.store.audit(&u.ID, u.Username, "change_password", "")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) defaultQuotaBytes() int64 { return s.cfg.DefaultQuotaGB * 1024 * 1024 * 1024 }

func (s *Server) ensureBootstrap() {
	n, _ := s.store.userCount()
	if n > 0 {
		return
	}
	password := s.cfg.AdminPassword
	generated := false
	if password == "" {
		password = randomPassword()
		generated = true
	}
	hash, err := hashPassword(password)
	if err != nil {
		log.Fatalf("bootstrap: hash failed: %v", err)
	}
	res, err := s.store.db.Exec(`INSERT INTO users(username,pass_hash,is_admin,quota_bytes,must_change_password,created_at) VALUES(?,?,1,?,1,?)`,
		s.cfg.AdminUser, hash, s.defaultQuotaBytes(), time.Now().UnixMilli())
	if err != nil {
		log.Fatalf("bootstrap: insert admin failed: %v", err)
	}
	if id, err := res.LastInsertId(); err == nil {
		if err := s.files.EnsureUser(id); err != nil {
			log.Fatalf("bootstrap: create user files failed: %v", err)
		}
	}
	if generated {
		log.Printf("============================================================")
		log.Printf(" iRead initial administrator: %s", s.cfg.AdminUser)
		log.Printf(" Initial admin password: %s", password)
		log.Printf(" 此密码仅在首次启动时打印一次，请立即登录并修改，不要公开分享日志。")
		log.Printf("============================================================")
	} else {
		log.Printf("iRead initial administrator %s created from IREAD_ADMIN_PASSWORD (must change on first login)", s.cfg.AdminUser)
	}
	_ = s.store.setSetting("bootstrapped", "true")
}
