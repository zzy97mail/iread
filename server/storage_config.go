package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type storageBackendRow struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Name           string `json:"name"`
	ConfigEnc      string `json:"-"`
	AccessMode     string `json:"accessMode"`
	PresignEnabled bool   `json:"presignEnabled"`
	CreatedAt      int64  `json:"createdAt"`
	UpdatedAt      int64  `json:"updatedAt"`
}

func normalizeAccessMode(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), "direct") {
		return "direct"
	}
	return "proxy"
}

func validateBackendAccess(kind, accessMode string, presignEnabled bool) error {
	accessMode = normalizeAccessMode(accessMode)
	if kind != "s3" {
		if accessMode == "direct" {
			return errors.New("当前版本仅支持 S3 直接下载")
		}
		if presignEnabled {
			return errors.New("只有 S3 后端支持预签名")
		}
	}
	if presignEnabled && accessMode != "direct" {
		return errors.New("开启预签名前需要先将访问方式设为 direct")
	}
	return nil
}

func normalizeStorageKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "local":
		return "local"
	case "webdav":
		return "webdav"
	case "s3":
		return "s3"
	default:
		return ""
	}
}

func storageConfigFromEnv(cfg *Config) StorageBackendConfig {
	return StorageBackendConfig{
		WebDAVURL: cfg.WebDAVBaseURL, WebDAVUser: cfg.WebDAVUser, WebDAVPass: cfg.WebDAVPass, WebDAVPrefix: cfg.WebDAVPrefix,
		S3Endpoint: cfg.S3Endpoint, S3Bucket: cfg.S3Bucket, S3AccessKey: cfg.S3AccessKey, S3SecretKey: cfg.S3SecretKey,
		S3Region: cfg.S3Region, S3UseSSL: cfg.S3UseSSL,
	}
}

func configKeyPath(dataDir string) string { return filepath.Join(dataDir, "config.key") }

func loadConfigKey(dataDir string) ([]byte, error) {
	if raw := strings.TrimSpace(os.Getenv("IREAD_CONFIG_KEY")); raw != "" {
		key, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(key) != 32 {
			return nil, errors.New("IREAD_CONFIG_KEY 必须是 32 字节的 base64")
		}
		return key, nil
	}
	path := configKeyPath(dataDir)
	if raw, err := os.ReadFile(path); err == nil {
		key, decodeErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if decodeErr != nil || len(key) != 32 {
			return nil, errors.New("config.key 损坏，无法读取存储凭据")
		}
		return key, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(key)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func encryptStorageConfig(key []byte, cfg StorageBackendConfig) (string, error) {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := append(nonce, gcm.Seal(nil, nonce, raw, nil)...)
	return base64.StdEncoding.EncodeToString(out), nil
}

func decryptStorageConfig(key []byte, value string) (StorageBackendConfig, error) {
	var cfg StorageBackendConfig
	if strings.TrimSpace(value) == "" {
		return cfg, nil
	}
	raw, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return cfg, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return cfg, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return cfg, err
	}
	if len(raw) < gcm.NonceSize() {
		return cfg, errors.New("invalid encrypted storage config")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(plain, &cfg); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func (s *Store) storageBackendRows() ([]storageBackendRow, error) {
	rows, err := s.db.Query(`SELECT id,kind,name,config_enc,access_mode,presign_enabled,created_at,updated_at FROM storage_backends ORDER BY created_at,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []storageBackendRow{}
	for rows.Next() {
		var row storageBackendRow
		if err := rows.Scan(&row.ID, &row.Kind, &row.Name, &row.ConfigEnc, &row.AccessMode, &row.PresignEnabled, &row.CreatedAt, &row.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *Store) storageBackendRow(id string) (*storageBackendRow, error) {
	var row storageBackendRow
	err := s.db.QueryRow(`SELECT id,kind,name,config_enc,access_mode,presign_enabled,created_at,updated_at FROM storage_backends WHERE id=?`, id).
		Scan(&row.ID, &row.Kind, &row.Name, &row.ConfigEnc, &row.AccessMode, &row.PresignEnabled, &row.CreatedAt, &row.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (s *Store) insertStorageBackend(row storageBackendRow) error {
	if row.AccessMode == "" {
		row.AccessMode = "proxy"
	}
	_, err := s.db.Exec(`INSERT INTO storage_backends(id,kind,name,config_enc,access_mode,presign_enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
		row.ID, row.Kind, row.Name, row.ConfigEnc, normalizeAccessMode(row.AccessMode), row.PresignEnabled, row.CreatedAt, row.UpdatedAt)
	return err
}

func (s *Store) updateStorageBackend(row storageBackendRow) error {
	_, err := s.db.Exec(`UPDATE storage_backends SET kind=?,name=?,config_enc=?,access_mode=?,presign_enabled=?,updated_at=? WHERE id=?`,
		row.Kind, row.Name, row.ConfigEnc, normalizeAccessMode(row.AccessMode), row.PresignEnabled, row.UpdatedAt, row.ID)
	return err
}

func (s *Store) deleteStorageBackend(id string) error {
	_, err := s.db.Exec(`DELETE FROM storage_backends WHERE id=?`, id)
	return err
}

func (s *Server) initStorageBackends(userRoot string) error {
	key, err := loadConfigKey(s.cfg.DataDir)
	if err != nil {
		return err
	}
	s.configKey = key
	rows, err := s.store.storageBackendRows()
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		kind := normalizeStorageKind(s.cfg.StorageBackend)
		if kind == "" {
			return fmt.Errorf("unsupported storage backend %q", s.cfg.StorageBackend)
		}
		cfg := storageConfigFromEnv(s.cfg)
		if kind == "local" {
			cfg = StorageBackendConfig{}
		}
		enc, err := encryptStorageConfig(key, cfg)
		if err != nil {
			return err
		}
		id := "be_" + randomHex(10)
		name := "本地磁盘"
		if kind == "webdav" {
			name = "WebDAV"
		} else if kind == "s3" {
			name = "S3"
		}
		now := time.Now().UnixMilli()
		accessMode := "proxy"
		presignEnabled := false
		if kind == "s3" {
			accessMode = normalizeAccessMode(s.cfg.DirectMode)
			presignEnabled = s.cfg.PresignEnabled
			if presignEnabled && accessMode == "proxy" {
				accessMode = "direct"
			}
		}
		row := storageBackendRow{ID: id, Kind: kind, Name: name, ConfigEnc: enc, AccessMode: accessMode, PresignEnabled: presignEnabled, CreatedAt: now, UpdatedAt: now}
		if err := s.store.insertStorageBackend(row); err != nil {
			return err
		}
		if err := s.store.setSetting("active_storage_backend", id); err != nil {
			return err
		}
		rows = []storageBackendRow{row}
	}
	activeID := s.store.getSetting("active_storage_backend", "")
	var active *storageBackendRow
	for i := range rows {
		if rows[i].ID == activeID {
			active = &rows[i]
			break
		}
	}
	if active == nil {
		activeID = rows[0].ID
		active = &rows[0]
		if err := s.store.setSetting("active_storage_backend", activeID); err != nil {
			return err
		}
	}
	if envKind := normalizeStorageKind(s.cfg.StorageBackend); envKind != "" && envKind != active.Kind {
		log.Printf("storage: IREAD_STORAGE=%s ignored; active backend is %s (%s); use storage migration to change", s.cfg.StorageBackend, active.Kind, active.ID)
	}
	cfg, err := decryptStorageConfig(key, active.ConfigEnc)
	if err != nil {
		return fmt.Errorf("无法解密存储后端配置: %w", err)
	}
	be, err := newBlobBackendFor(active.Kind, userRoot, cfg)
	if err != nil {
		return err
	}
	s.blobs = be
	s.activeBackendID = active.ID
	_ = s.store.invalidateBackendCopiesForActive(active.ID)
	if s.blobPool == nil {
		s.blobPool = map[string]BlobBackend{}
	}
	s.blobPool[active.ID] = be
	s.cfg.StorageBackend = active.Kind
	if active.Kind == "local" {
		s.cfg.StorageLocalDir = effectiveLocalDir(cfg, userRoot)
	}
	return nil
}

func (s *Server) storageBackendPublic(row storageBackendRow, active bool) (map[string]any, error) {
	cfg, err := decryptStorageConfig(s.configKey, row.ConfigEnc)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"id": row.ID, "kind": row.Kind, "name": row.Name, "active": active,
		"accessMode": normalizeAccessMode(row.AccessMode), "presignEnabled": row.PresignEnabled,
		"createdAt": row.CreatedAt, "updatedAt": row.UpdatedAt,
		"config": map[string]any{
			"localDir": cfg.LocalDir, "localDirEffective": effectiveLocalDir(cfg, s.files.Root()),
			"webdavUrl": cfg.WebDAVURL, "webdavUser": cfg.WebDAVUser, "webdavPrefix": cfg.WebDAVPrefix,
			"webdavPassSet": cfg.WebDAVPass != "",
			"s3Endpoint":    cfg.S3Endpoint, "s3Bucket": cfg.S3Bucket, "s3Region": cfg.S3Region, "s3UseSSL": cfg.S3UseSSL,
			"s3AccessKey": cfg.S3AccessKey, "s3SecretKeySet": cfg.S3SecretKey != "",
		},
	}, nil
}

func storageBackendInput(r *http.Request) (StorageBackendConfig, string, string, string, *bool, error) {
	var req struct {
		Kind           string               `json:"kind"`
		Name           string               `json:"name"`
		Config         StorageBackendConfig `json:"config"`
		AccessMode     string               `json:"accessMode"`
		PresignEnabled *bool                `json:"presignEnabled"`
	}
	if err := decodeJSON(r, &req); err != nil {
		return StorageBackendConfig{}, "", "", "", nil, err
	}
	return req.Config, normalizeStorageKind(req.Kind), strings.TrimSpace(req.Name), req.AccessMode, req.PresignEnabled, nil
}

func (s *Server) testStorageBackend(kind string, cfg StorageBackendConfig) error {
	be, err := newBlobBackendFor(kind, s.files.Root(), cfg)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return be.Health(ctx)
}

func (s *Server) storageBackendBlobCount(id string) int {
	var n int
	_ = s.store.data.QueryRow(`SELECT COUNT(*) FROM blobs WHERE backend_id=?`, id).Scan(&n)
	return n
}

func normalizeBackendConfig(kind string, cfg StorageBackendConfig) (StorageBackendConfig, error) {
	if kind == "local" {
		dir, err := normalizeLocalDir(cfg.LocalDir)
		if err != nil {
			return StorageBackendConfig{}, err
		}
		// Local backends only keep the directory; remote credentials must not
		// leak into a local config if an admin switches the kind.
		return StorageBackendConfig{LocalDir: dir}, nil
	}
	cfg.LocalDir = ""
	return cfg, nil
}

func (s *Server) validateLocalBackendDir(cfg StorageBackendConfig, excludeID string) error {
	userRoot := filepath.Clean(s.files.Root())
	dir := effectiveLocalDir(cfg, userRoot)
	if cfg.LocalDir != "" {
		if filepath.Clean(dir) == userRoot {
			return errors.New("本地存储目录与用户数据根目录相同；请留空以沿用用户数据根目录")
		}
		if nestedPath(userRoot, dir) || nestedPath(dir, userRoot) {
			return errors.New("本地存储目录不能与用户数据根目录互相包含")
		}
	}
	rows, err := s.store.storageBackendRows()
	if err != nil {
		return err
	}
	for _, row := range rows {
		if row.ID == excludeID || row.Kind != "local" {
			continue
		}
		otherCfg, err := decryptStorageConfig(s.configKey, row.ConfigEnc)
		if err != nil {
			return err
		}
		otherDir := effectiveLocalDir(otherCfg, userRoot)
		if nestedPath(otherDir, dir) || nestedPath(dir, otherDir) {
			return fmt.Errorf("本地存储目录与后端 %q 重叠", row.Name)
		}
	}
	return nil
}

func (s *Server) handleStorageBackends(w http.ResponseWriter, r *http.Request) {
	rows, err := s.store.storageBackendRows()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取存储后端失败")
		return
	}
	switch r.Method {
	case http.MethodGet:
		list := make([]map[string]any, 0, len(rows))
		for _, row := range rows {
			item, err := s.storageBackendPublic(row, row.ID == s.activeBackendID)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "config_error", "读取存储配置失败")
				return
			}
			list = append(list, item)
		}
		writeJSON(w, http.StatusOK, map[string]any{"backends": list, "activeId": s.activeBackendID})
	case http.MethodPost:
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能修改后端")
			return
		}
		cfg, kind, name, accessInput, presignInput, err := storageBackendInput(r)
		if err != nil || kind == "" {
			writeErr(w, http.StatusBadRequest, "bad_request", "请填写有效的存储类型")
			return
		}
		if name == "" {
			name = kind
		}
		accessMode := normalizeAccessMode(accessInput)
		presignEnabled := presignInput != nil && *presignInput
		if err := validateBackendAccess(kind, accessMode, presignEnabled); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		cfg, err = normalizeBackendConfig(kind, cfg)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if kind == "local" {
			if err := s.validateLocalBackendDir(cfg, ""); err != nil {
				writeErr(w, http.StatusConflict, "local_dir_conflict", err.Error())
				return
			}
		}
		if err := s.testStorageBackend(kind, cfg); err != nil {
			writeErr(w, http.StatusBadGateway, "storage_test_failed", "存储检查失败: "+err.Error())
			return
		}
		enc, err := encryptStorageConfig(s.configKey, cfg)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "config_error", "无法保存存储配置")
			return
		}
		now := time.Now().UnixMilli()
		row := storageBackendRow{ID: "be_" + randomHex(10), Kind: kind, Name: name, ConfigEnc: enc, AccessMode: accessMode, PresignEnabled: presignEnabled, CreatedAt: now, UpdatedAt: now}
		if err := s.store.insertStorageBackend(row); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "保存存储后端失败")
			return
		}
		item, _ := s.storageBackendPublic(row, false)
		writeJSON(w, http.StatusCreated, map[string]any{"backend": item})
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleStorageBackendByID(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/admin/storage/backends/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeErr(w, http.StatusNotFound, "not_found", "存储后端不存在")
		return
	}
	id := parts[0]
	row, err := s.store.storageBackendRow(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db_error", "读取存储后端失败")
		return
	}
	if row == nil {
		writeErr(w, http.StatusNotFound, "not_found", "存储后端不存在")
		return
	}
	oldCfg, err := decryptStorageConfig(s.configKey, row.ConfigEnc)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "config_error", "读取存储配置失败")
		return
	}
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	if action == "test" {
		if r.Method != http.MethodPost {
			methodNotAllowed(w)
			return
		}
		if err := s.testStorageBackend(row.Kind, oldCfg); err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if action == "activate" {
		if r.Method != http.MethodPost {
			methodNotAllowed(w)
			return
		}
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能切换后端")
			return
		}
		if row.ID == s.activeBackendID {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeId": row.ID})
			return
		}
		var blobs int
		if err := s.store.data.QueryRow(`SELECT COUNT(*) FROM blobs`).Scan(&blobs); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "无法检查存储数据")
			return
		}
		if blobs > 0 {
			writeErr(w, http.StatusConflict, "migration_required", "已有文件，请先执行存储迁移，不能直接切换后端")
			return
		}
		if err := s.testStorageBackend(row.Kind, oldCfg); err != nil {
			writeErr(w, http.StatusBadGateway, "storage_test_failed", "存储检查失败: "+err.Error())
			return
		}
		be, err := newBlobBackendFor(row.Kind, s.files.Root(), oldCfg)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "storage_error", err.Error())
			return
		}
		if err := s.store.setSetting("active_storage_backend", row.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "保存活动后端失败")
			return
		}
		s.blobs = be
		s.activeBackendID = row.ID
		_ = s.store.invalidateBackendCopiesForActive(row.ID)
		if s.blobPool == nil {
			s.blobPool = map[string]BlobBackend{}
		}
		s.blobPool[row.ID] = be
		s.cfg.StorageBackend = row.Kind
		if row.Kind == "local" {
			s.cfg.StorageLocalDir = effectiveLocalDir(oldCfg, s.files.Root())
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeId": row.ID})
		return
	}
	if action != "" {
		writeErr(w, http.StatusNotFound, "not_found", "接口不存在")
		return
	}
	switch r.Method {
	case http.MethodGet:
		item, _ := s.storageBackendPublic(*row, row.ID == s.activeBackendID)
		writeJSON(w, http.StatusOK, map[string]any{"backend": item})
	case http.MethodPatch, http.MethodPut:
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能修改后端")
			return
		}
		cfg, kind, name, accessInput, presignInput, err := storageBackendInput(r)
		if err != nil || kind == "" {
			writeErr(w, http.StatusBadRequest, "bad_request", "请填写有效的存储类型")
			return
		}
		if name == "" {
			name = row.Name
		}
		accessMode := row.AccessMode
		if accessInput != "" {
			accessMode = normalizeAccessMode(accessInput)
		}
		presignEnabled := row.PresignEnabled
		if presignInput != nil {
			presignEnabled = *presignInput
		}
		if err := validateBackendAccess(kind, accessMode, presignEnabled); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		blobCount := s.storageBackendBlobCount(row.ID)
		if kind != row.Kind && blobCount > 0 {
			writeErr(w, http.StatusConflict, "in_use", "已有文件使用此存储后端，不能修改类型")
			return
		}
		cfg, err = normalizeBackendConfig(kind, cfg)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if kind == "local" {
			oldLocalDir := effectiveLocalDir(oldCfg, s.files.Root())
			newLocalDir := effectiveLocalDir(cfg, s.files.Root())
			if blobCount > 0 && oldLocalDir != newLocalDir {
				writeErr(w, http.StatusConflict, "in_use", "已有文件使用此存储后端，不能修改本地存储目录；请新建本地后端后迁移")
				return
			}
			if err := s.validateLocalBackendDir(cfg, row.ID); err != nil {
				writeErr(w, http.StatusConflict, "local_dir_conflict", err.Error())
				return
			}
		} else {
			if cfg.WebDAVPass == "" {
				cfg.WebDAVPass = oldCfg.WebDAVPass
			}
			if cfg.S3SecretKey == "" {
				cfg.S3SecretKey = oldCfg.S3SecretKey
			}
		}
		if err := s.testStorageBackend(kind, cfg); err != nil {
			writeErr(w, http.StatusBadGateway, "storage_test_failed", "存储检查失败: "+err.Error())
			return
		}
		enc, err := encryptStorageConfig(s.configKey, cfg)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "config_error", "无法保存存储配置")
			return
		}
		row.Kind, row.Name, row.ConfigEnc, row.AccessMode, row.PresignEnabled, row.UpdatedAt = kind, name, enc, normalizeAccessMode(accessMode), presignEnabled, time.Now().UnixMilli()
		if err := s.store.updateStorageBackend(*row); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "保存存储后端失败")
			return
		}
		s.invalidateBlobBackend(row.ID)
		if row.ID == s.activeBackendID {
			be, buildErr := newBlobBackendFor(row.Kind, s.files.Root(), cfg)
			if buildErr != nil {
				writeErr(w, http.StatusInternalServerError, "storage_error", "重建存储后端失败")
				return
			}
			s.blobs = be
			if s.blobPool == nil {
				s.blobPool = map[string]BlobBackend{}
			}
			s.blobPool[row.ID] = be
			s.cfg.StorageBackend = row.Kind
			if row.Kind == "local" {
				s.cfg.StorageLocalDir = effectiveLocalDir(cfg, s.files.Root())
			}
		}
		item, _ := s.storageBackendPublic(*row, row.ID == s.activeBackendID)
		writeJSON(w, http.StatusOK, map[string]any{"backend": item})
	case http.MethodDelete:
		if s.storageWritesBlocked() {
			writeErr(w, http.StatusServiceUnavailable, "storage_busy", "存储迁移或备份进行中，暂时不能删除后端")
			return
		}
		if row.ID == s.activeBackendID {
			writeErr(w, http.StatusConflict, "in_use", "不能删除当前活动存储后端")
			return
		}
		if s.storageBackendBlobCount(row.ID) > 0 {
			writeErr(w, http.StatusConflict, "in_use", "已有文件使用此存储后端")
			return
		}
		var oldCopies int
		_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM blob_backend_copies WHERE (source_backend_id=? OR target_backend_id=?) AND state IN (?,?)`,
			row.ID, row.ID, oldBackendCopyPending, oldBackendCopyFailed).Scan(&oldCopies)
		if oldCopies > 0 {
			writeErr(w, http.StatusConflict, "in_use", "仍有旧后端副本账本引用此存储后端")
			return
		}
		var openSessions int
		_ = s.store.db.QueryRow(`SELECT COUNT(*) FROM upload_sessions WHERE backend_id=? AND status IN (?,?) AND expires_at>?`,
			row.ID, uploadSessionStatusOpen, uploadSessionStatusWork, time.Now().UnixMilli()).Scan(&openSessions)
		if openSessions > 0 {
			writeErr(w, http.StatusConflict, "in_use", "有上传会话正在使用此存储后端")
			return
		}
		if err := s.store.deleteStorageBackend(row.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "db_error", "删除存储后端失败")
			return
		}
		s.invalidateBlobBackend(row.ID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		methodNotAllowed(w)
	}
}
