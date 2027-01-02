package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newBackupPolicyTestServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	store, err := openDB(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.data.Close(); _ = store.db.Close() })
	root := filepath.Join(dir, "users")
	srv := &Server{cfg: &Config{DataDir: dir, DBPath: filepath.Join(dir, "accounts.sqlite"), StorageBackend: "local"}, store: store, files: NewUserFolders(root)}
	if err := srv.initStorageBackends(root); err != nil {
		t.Fatal(err)
	}
	return srv
}

func waitForStorageJob(t *testing.T, srv *Server, id string) *StorageJob {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		job, err := srv.store.storageJob(id)
		if err != nil {
			t.Fatal(err)
		}
		if job != nil && (job.State == "done" || job.State == "failed") {
			return job
		}
		if time.Now().After(deadline) {
			t.Fatalf("backup job %s did not finish: %#v", id, job)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestBackupPolicyScheduleOffsiteAndRetention(t *testing.T) {
	srv := newBackupPolicyTestServer(t)
	policy := BackupPolicy{
		Enabled: true, Frequency: "daily", Time: "03:00", Timezone: "UTC",
		RetainCount: 1, OffsiteBackendID: srv.activeBackendID, OffsitePrefix: "tests", VerifyAfterCopy: true,
	}
	_ = policy
	policy.NextRunAt = time.Now().Add(-time.Minute).UnixMilli()
	if err := srv.saveBackupPolicy(policy); err != nil {
		t.Fatal(err)
	}
	srv.backupSchedulerTick(time.Now())
	current := srv.loadBackupPolicy()
	if current.LastJobID == "" {
		t.Fatalf("scheduler did not start a backup: %+v", current)
	}
	job := waitForStorageJob(t, srv, current.LastJobID)
	if job.State != "done" {
		t.Fatalf("scheduled backup failed: %+v", job)
	}
	srv.backupSchedulerTick(time.Now())
	current = srv.loadBackupPolicy()
	if current.LastSuccessAt == 0 || current.LastJobID != "" || current.LastError != "" {
		t.Fatalf("scheduler did not finalize success: %+v", current)
	}
	if !strings.HasPrefix(backupFileFromJob(job), autoBackupPrefix) {
		t.Fatalf("scheduled backup filename lacks auto marker: %q", backupFileFromJob(job))
	}
	offsite, err := srv.listOffsiteBackups(current)
	if err != nil || len(offsite) != 1 {
		t.Fatalf("offsite backups = %#v err=%v", offsite, err)
	}
	// A second scheduled backup should trigger retention of the older auto
	// backup while keeping the newest one.
	current.NextRunAt = time.Now().Add(-time.Minute).UnixMilli()
	if err := srv.saveBackupPolicy(current); err != nil {
		t.Fatal(err)
	}
	srv.backupSchedulerTick(time.Now())
	current = srv.loadBackupPolicy()
	if current.LastJobID == "" {
		t.Fatalf("second scheduled backup did not start: %+v", current)
	}
	second := waitForStorageJob(t, srv, current.LastJobID)
	if second.State != "done" {
		t.Fatalf("second scheduled backup failed: %+v", second)
	}
	srv.backupSchedulerTick(time.Now())
	current = srv.loadBackupPolicy()
	if current.LastError != "" {
		t.Fatalf("second scheduler finalize error: %+v", current)
	}
	files, err := srv.backupFiles()
	if err != nil {
		t.Fatal(err)
	}
	autoCount := 0
	for _, file := range files {
		if strings.HasPrefix(file.Filename, autoBackupPrefix) {
			autoCount++
		}
	}
	if autoCount != 1 {
		t.Fatalf("auto backup retention kept %d files, want 1: %#v", autoCount, files)
	}
}

func TestBackupPolicyRejectsInvalidSettingsAndSkipsBusy(t *testing.T) {
	srv := newBackupPolicyTestServer(t)
	// API-level validation.
	body, _ := json.Marshal(BackupPolicy{Enabled: true, Frequency: "daily", Time: "03:00", Timezone: "Not/AZone", OffsitePrefix: "x"})
	r := httptest.NewRequest(http.MethodPut, "/api/admin/backup-policy", strings.NewReader(string(body)))
	w := httptest.NewRecorder()
	srv.handleBackupPolicy(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("invalid timezone status = %d: %s", w.Code, w.Body)
	}
	// An active upload reservation prevents a scheduled backup from starting.
	policy := BackupPolicy{Enabled: true, Frequency: "daily", Time: "03:00", Timezone: "UTC", NextRunAt: time.Now().Add(-time.Minute).UnixMilli()}
	if err := srv.saveBackupPolicy(policy); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if _, err := srv.store.db.Exec(`INSERT INTO upload_sessions(id,user_id,kind,name,size,sha256,received,chunk_size,backend_id,temp_path,status,reserved_bytes,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		"up_busy", 1, "book", "busy.txt", 10, strings.Repeat("a", 64), 0, 1024, "", "", uploadSessionStatusOpen, 10, now, now, now+int64(time.Hour/time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	srv.backupSchedulerTick(time.Now())
	current := srv.loadBackupPolicy()
	if current.LastJobID != "" || !strings.Contains(current.LastError, "活跃上传") {
		t.Fatalf("busy skip state = %+v", current)
	}
}

func TestOffsiteBackupRestore(t *testing.T) {
	srv := newBackupPolicyTestServer(t)
	res, err := srv.store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "offsite-restore", "", 1<<30, 1)
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := res.LastInsertId()
	if err := srv.files.EnsureUser(uid); err != nil {
		t.Fatal(err)
	}
	job, err := srv.startBackupJob()
	if err != nil {
		t.Fatal(err)
	}
	job = waitForStorageJob(t, srv, job.ID)
	if job.State != "done" {
		t.Fatalf("backup = %+v", job)
	}
	filename := backupFileFromJob(job)
	policy := BackupPolicy{OffsiteBackendID: srv.activeBackendID, OffsitePrefix: "tests", VerifyAfterCopy: true}
	if err := srv.copyBackupOffsite(policy, filename); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.store.db.Exec(`INSERT INTO users(username,pass_hash,quota_bytes,created_at) VALUES(?,?,?,?)`, "after-backup", "", 1<<30, 2); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.restoreOffsiteBackup(policy, filename); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := srv.store.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("offsite restore users = %d, want 1", count)
	}
	var username string
	if err := srv.store.db.QueryRow(`SELECT username FROM users WHERE id=?`, uid).Scan(&username); err != nil {
		t.Fatal(err)
	}
	if username != "offsite-restore" {
		t.Fatalf("offsite restore username = %q", username)
	}
}
