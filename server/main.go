package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed webdist
var embeddedWeb embed.FS

const ireadAppVersion = "0.25.1"

type Server struct {
	uploadLocks           [64]sync.Mutex
	loginMu               sync.Mutex
	loginTries            map[string]*loginAttempt
	cfg                   *Config
	store                 *Store
	files                 *UserFolders
	contentLocks          [64]sync.Mutex
	storageMu             sync.RWMutex
	blobs                 BlobBackend
	configKey             []byte
	activeBackendID       string
	blobPoolMu            sync.Mutex
	blobPool              map[string]BlobBackend
	storageActivityMu     sync.RWMutex
	storageActivity       *storageActivity
	storageJobWorkerState storageJobWorkerState
	restoreMu             sync.RWMutex
	restoreActive         atomic.Bool
	webFS                 fs.FS
	mux                   *http.ServeMux
	readMetrics           storageReadMetrics
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"error": code, "message": message})
}

func methodNotAllowed(w http.ResponseWriter) {
	writeErr(w, http.StatusMethodNotAllowed, "method_not_allowed", "方法不允许")
}

func (s *Server) setupRoutes() {
	m := http.NewServeMux()
	m.HandleFunc("/api/health", s.handleHealth)
	m.HandleFunc("/api/auth/register", s.handleRegister)
	m.HandleFunc("/api/auth/login", s.handleLogin)
	m.HandleFunc("/api/auth/logout", s.handleLogout)
	m.HandleFunc("/api/me", s.requireAuth(s.handleMe))
	m.HandleFunc("/api/me/password", s.requireAuth(s.handleChangePassword))
	m.HandleFunc("/api/me/sessions", s.requireAuth(s.handleMySessions))
	m.HandleFunc("/api/sync/pull", s.requireAuth(s.handleSyncPull))
	m.HandleFunc("/api/sync/snapshot", s.requireAuth(s.handleSyncSnapshot))
	m.HandleFunc("/api/sync/push", s.requireAuth(s.handleSyncPush))
	m.HandleFunc("/api/blobs", s.requireAuth(s.handleBlobs))
	m.HandleFunc("/api/blobs/", s.requireAuth(s.handleBlobByID))
	m.HandleFunc("/api/uploads", s.requireAuth(func(w http.ResponseWriter, r *http.Request) { s.handleUploads(w, r) }))
	m.HandleFunc("/api/uploads/", s.requireAuth(func(w http.ResponseWriter, r *http.Request) { s.handleUploadByID(w, r, userFrom(r)) }))
	m.HandleFunc("/api/settings", s.requireAuth(s.handleClientSettings))
	m.HandleFunc("/api/me/storage", s.requireAuth(s.handleMyStorage))
	m.HandleFunc("/api/me/storage/cleanup", s.requireAuth(s.handleMyStorageCleanup))
	m.HandleFunc("/api/me/export", s.requireAuth(s.handleMyExport))
	m.HandleFunc("/api/admin/stats", s.requireAdmin(s.handleAdminStats))
	m.HandleFunc("/api/admin/users", s.requireAdmin(s.handleAdminUsers))
	m.HandleFunc("/api/admin/users/", s.requireAdmin(s.handleAdminUserByID))
	m.HandleFunc("/api/admin/settings", s.requireAdmin(s.handleAdminSettings))
	m.HandleFunc("/api/admin/storage", s.requireAdmin(s.handleAdminStorage))
	m.HandleFunc("/api/admin/storage/test", s.requireAdmin(s.handleAdminStorageTest))
	m.HandleFunc("/api/admin/storage/cache/cleanup", s.requireAdmin(s.handleAdminStorageCacheCleanup))
	m.HandleFunc("/api/admin/storage/integrity", s.requireAdmin(s.handleStorageIntegrity))
	m.HandleFunc("/api/admin/storage/backends", s.requireAdmin(s.handleStorageBackends))
	m.HandleFunc("/api/admin/storage/backends/", s.requireAdmin(s.handleStorageBackendByID))
	m.HandleFunc("/api/admin/storage/jobs", s.requireAdmin(s.handleStorageJobs))
	m.HandleFunc("/api/admin/storage/jobs/", s.requireAdmin(s.handleStorageJobByID))
	m.HandleFunc("/api/admin/storage/old-copies", s.requireAdmin(s.handleOldBackendCopies))
	m.HandleFunc("/api/admin/storage/old-copies/cleanup", s.requireAdmin(s.handleOldBackendCleanup))
	m.HandleFunc("/api/admin/backups", s.requireAdmin(s.handleBackups))
	m.HandleFunc("/api/admin/backups/upload", s.requireAdmin(s.handleBackupUpload))
	m.HandleFunc("/api/admin/backups/", s.requireAdmin(s.handleBackupByFilename))
	m.HandleFunc("/api/admin/backup-policy", s.requireAdmin(s.handleBackupPolicy))
	m.HandleFunc("/api/admin/backups/offsite", s.requireAdmin(s.handleOffsiteBackups))
	m.HandleFunc("/api/admin/backups/offsite/", s.requireAdmin(s.handleOffsiteBackupByFilename))
	m.HandleFunc("/api/admin/audit", s.requireAdmin(s.handleAdminAudit))
	m.HandleFunc("/api/admin/devices", s.requireAdmin(s.handleAdminDevices))
	m.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusNotFound, "not_found", "接口不存在")
	})
	m.HandleFunc("/", s.handleWeb)
	s.mux = m
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "name": "iread-sync-server", "time": time.Now().UnixMilli(),
		"storage": s.cfg.StorageBackend,
	})
}

func contentTypeOf(p string) string {
	switch strings.ToLower(path.Ext(p)) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json", ".webmanifest":
		return "application/manifest+json"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".ttf":
		return "font/ttf"
	case ".wasm":
		return "application/wasm"
	case ".epub":
		return "application/epub+zip"
	case ".pdf":
		return "application/pdf"
	case ".txt":
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func serveWebFile(w http.ResponseWriter, r *http.Request, fsys fs.FS, name string) {
	f, err := fsys.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		data, err := io.ReadAll(f)
		if err != nil {
			http.Error(w, "read error", http.StatusInternalServerError)
			return
		}
		rs = bytes.NewReader(data)
	}
	w.Header().Set("Content-Type", contentTypeOf(name))
	http.ServeContent(w, r, info.Name(), info.ModTime(), rs)
}

func (s *Server) handleWeb(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/")
	if p == "" {
		p = "index.html"
	}
	cleaned := path.Clean("/" + p)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if strings.Contains(cleaned, "..") {
		http.NotFound(w, r)
		return
	}
	info, err := fs.Stat(s.webFS, cleaned)
	if err != nil || info.IsDir() {
		if strings.Contains(cleaned, ".") && !strings.HasSuffix(cleaned, ".html") {
			http.NotFound(w, r)
			return
		}
		cleaned = "index.html"
	}
	if strings.HasPrefix(cleaned, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	serveWebFile(w, r, s.webFS, cleaned)
}

func (s *Server) init() error {
	if err := os.MkdirAll(s.cfg.DataDir, 0o755); err != nil {
		return err
	}
	if err := s.migrateLegacyData(); err != nil {
		return err
	}
	st, err := openDB(s.cfg.DBPath)
	if err != nil {
		return err
	}
	s.store = st
	userRoot := filepath.Join(s.cfg.DataDir, "users")
	if configured := st.getSetting("user_data_dir", ""); configured != "" {
		userRoot = configured
	}
	s.files = NewUserFolders(userRoot)
	if err := os.MkdirAll(userRoot, 0o755); err != nil {
		return err
	}
	if err := s.initStorageBackends(userRoot); err != nil {
		return err
	}
	if err := s.loadUserContent(); err != nil {
		return err
	}
	s.cleanupStorageTemp()
	s.cleanupBackupTemp()
	s.cleanupUploadSessions()
	if s.cfg.BlobCacheBytes > 0 {
		_, _ = s.pruneBlobCache(s.cfg.BlobCacheBytes)
	}
	if err := s.resumeStorageJobs(); err != nil {
		return err
	}
	if v := st.getSetting("allow_register", boolStr(s.cfg.AllowRegister)); v != "" {
		s.cfg.AllowRegister = v == "true"
	}
	sub, err := fs.Sub(embeddedWeb, "webdist")
	if err != nil {
		return err
	}
	if _, err := fs.Stat(sub, "index.html"); err == nil {
		s.webFS = sub
	} else if s.cfg.WebDir != "" {
		abs, _ := filepath.Abs(s.cfg.WebDir)
		s.webFS = os.DirFS(abs)
	} else {
		s.webFS = os.DirFS(".")
	}
	if s.cfg.WebDir != "" {
		abs, _ := filepath.Abs(s.cfg.WebDir)
		s.webFS = os.DirFS(abs)
	}
	s.ensureBootstrap()
	s.compactSyncHistory()
	s.setupRoutes()
	go s.backupSchedulerLoop()
	go s.maintenanceLoop()
	return nil
}

func (s *Server) compactSyncHistory() {
	if s.cfg == nil || s.cfg.SyncRetentionDays <= 0 {
		return
	}
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	marker, removed, err := s.store.compactChanges(s.cfg.SyncRetentionDays)
	if err != nil {
		log.Printf("sync history compaction failed: %v", err)
		return
	}
	if removed > 0 {
		log.Printf("sync history compacted through seq %d (%d changes removed)", marker, removed)
		if err := s.persistAllUsers(); err != nil {
			log.Printf("persist compacted user files failed: %v", err)
		}
	}
}

func main() {
	cfg := loadConfig()
	srv := &Server{cfg: cfg}
	if err := srv.init(); err != nil {
		log.Fatalf("init failed: %v", err)
	}
	go func() {
		t := time.NewTicker(time.Hour)
		for range t.C {
			srv.restoreMu.RLock()
			if !srv.restoreActive.Load() {
				srv.store.expireSessions()
				srv.compactSyncHistory()
			}
			srv.restoreMu.RUnlock()
		}
	}()
	httpSrv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           withSecurity(srv.withRestoreGuard(srv.mux)),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("iRead sync-server listening on %s (data=%s storage=%s)", cfg.Addr, cfg.DataDir, cfg.StorageBackend)
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}

func (s *Server) withRestoreGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			next.ServeHTTP(w, r)
			return
		}
		isRestore := strings.HasPrefix(r.URL.Path, "/api/admin/backups/") && strings.HasSuffix(r.URL.Path, "/restore")
		if isRestore {
			next.ServeHTTP(w, r)
			return
		}
		if s.restoreActive.Load() {
			writeErr(w, http.StatusServiceUnavailable, "restore_in_progress", "数据恢复中，请稍后再试")
			return
		}
		s.restoreMu.RLock()
		defer s.restoreMu.RUnlock()
		if s.restoreActive.Load() {
			writeErr(w, http.StatusServiceUnavailable, "restore_in_progress", "数据恢复中，请稍后再试")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func withSecurity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		limit := int64(1 << 30)
		if r.URL.Path == "/api/admin/backups/upload" {
			limit = 32 << 30
		}
		r.Body = http.MaxBytesReader(w, r.Body, limit)
		next.ServeHTTP(w, r)
	})
}
