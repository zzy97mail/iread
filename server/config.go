package main

import (
	"crypto/rand"
	"encoding/hex"
	"flag"
	"log"
	"os"
	"path/filepath"
	"strconv"
)

// Config holds runtime configuration sourced from flags + environment.
type Config struct {
	Addr              string
	DataDir           string
	DBPath            string
	WebDir            string
	AdminUser         string
	AdminPassword     string
	AllowRegister     bool
	DefaultQuotaGB    int64
	StorageBackend    string // local | webdav | s3
	StorageLocalDir   string
	WebDAVBaseURL     string
	WebDAVUser        string
	WebDAVPass        string
	WebDAVPrefix      string
	S3Endpoint        string
	S3Bucket          string
	S3AccessKey       string
	S3SecretKey       string
	S3Region          string
	S3UseSSL          bool
	DirectMode        string // proxy | direct
	PresignEnabled    bool
	SyncRetentionDays int64
	BlobCacheBytes    int64
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return def
	}
	return b
}

func envInt64(key string, def int64) int64 {
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return def
	}
	return n
}

func loadConfig() *Config {
	c := &Config{}
	flag.StringVar(&c.Addr, "addr", envOr("IREAD_ADDR", "127.0.0.1:8787"), "listen address")
	flag.StringVar(&c.DataDir, "data", envOr("IREAD_DATA_DIR", "./data"), "data directory (db + local blobs)")
	flag.StringVar(&c.WebDir, "web", envOr("IREAD_WEB_DIR", ""), "optional directory of built web assets (overrides embedded assets)")
	flag.StringVar(&c.AdminUser, "admin-user", envOr("IREAD_ADMIN_USER", "admin"), "initial administrator username")
	flag.StringVar(&c.AdminPassword, "admin-password", envOr("IREAD_ADMIN_PASSWORD", ""), "initial administrator password; empty = random, printed to log once")
	flag.Int64Var(&c.DefaultQuotaGB, "quota-gb", envInt64("IREAD_DEFAULT_USER_QUOTA_GB", 10), "default per-user quota in GB")
	flag.StringVar(&c.StorageBackend, "storage", envOr("IREAD_STORAGE", "local"), "blob backend: local | webdav | s3")
	flag.Int64Var(&c.SyncRetentionDays, "sync-retention-days", envInt64("IREAD_SYNC_RETENTION_DAYS", 90), "sync history retention in days; 0 disables compaction")
	flag.Int64Var(&c.BlobCacheBytes, "blob-cache-mb", envInt64("IREAD_BLOB_CACHE_MB", 2048), "remote blob cache size in MiB; 0 disables")
	flag.Parse()
	c.BlobCacheBytes *= 1 << 20

	abs, err := filepath.Abs(c.DataDir)
	if err == nil {
		c.DataDir = abs
	}
	c.DBPath = filepath.Join(c.DataDir, "accounts.sqlite")
	c.StorageLocalDir = filepath.Join(c.DataDir, "blobs")
	c.AllowRegister = envBool("IREAD_ALLOW_REGISTER", true)
	c.WebDAVBaseURL = envOr("IREAD_WEBDAV_URL", "")
	c.WebDAVUser = envOr("IREAD_WEBDAV_USER", "")
	c.WebDAVPass = envOr("IREAD_WEBDAV_PASS", "")
	c.WebDAVPrefix = envOr("IREAD_WEBDAV_PREFIX", "iread")
	c.S3Endpoint = envOr("IREAD_S3_ENDPOINT", "")
	c.S3Bucket = envOr("IREAD_S3_BUCKET", "")
	c.S3AccessKey = envOr("IREAD_S3_ACCESS_KEY", "")
	c.S3SecretKey = envOr("IREAD_S3_SECRET_KEY", "")
	c.S3Region = envOr("IREAD_S3_REGION", "us-east-1")
	c.S3UseSSL = envBool("IREAD_S3_USE_SSL", true)
	c.DirectMode = envOr("IREAD_BLOB_MODE", "proxy")
	c.PresignEnabled = envBool("IREAD_S3_PRESIGN", false)
	return c
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		log.Fatalf("crypto/rand failed: %v", err)
	}
	return hex.EncodeToString(b)
}

// randomPassword generates a human-transcribable 4x4 password.
func randomPassword() string {
	const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	out := make([]byte, 0, 19)
	buf := make([]byte, 32)
	for len(out) < 19 {
		if _, err := rand.Read(buf); err != nil {
			log.Fatalf("crypto/rand failed: %v", err)
		}
		for _, b := range buf {
			if len(out) >= 19 {
				break
			}
			if len(out)%5 == 4 {
				out = append(out, '-')
				continue
			}
			out = append(out, alphabet[int(b)%len(alphabet)])
		}
	}
	return string(out)
}
