package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/studio-b12/gowebdav"
)

// BlobBackend abstracts large binary storage (book files, fonts).
// Metadata + sync state always live in SQLite; only bytes go here.
type BlobBackend interface {
	Name() string
	Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error
	Open(ctx context.Context, key string) (io.ReadCloser, error)
	Delete(ctx context.Context, key string) error
	Health(ctx context.Context) error
}

func newBlobBackend(cfg *Config, st *Store) (BlobBackend, error) {
	switch strings.ToLower(cfg.StorageBackend) {
	case "", "local":
		if err := os.MkdirAll(cfg.StorageLocalDir, 0o755); err != nil {
			return nil, err
		}
		return &localBackend{dir: cfg.StorageLocalDir}, nil
	case "webdav":
		if cfg.WebDAVBaseURL == "" {
			return nil, errors.New("IREAD_STORAGE=webdav 需要设置 IREAD_WEBDAV_URL")
		}
		c := gowebdav.NewClient(cfg.WebDAVBaseURL, cfg.WebDAVUser, cfg.WebDAVPass)
		prefix := strings.Trim(cfg.WebDAVPrefix, "/")
		if prefix != "" {
			_ = c.MkdirAll(prefix, 0o755)
		}
		_ = c.Connect()
		return &webdavBackend{client: c, prefix: prefix}, nil
	case "s3":
		if cfg.S3Endpoint == "" || cfg.S3Bucket == "" {
			return nil, errors.New("IREAD_STORAGE=s3 需要设置 IREAD_S3_ENDPOINT 与 IREAD_S3_BUCKET")
		}
		cl, err := minio.New(cfg.S3Endpoint, &minio.Options{
			Creds:  credentials.NewStaticV4(cfg.S3AccessKey, cfg.S3SecretKey, ""),
			Secure: cfg.S3UseSSL,
			Region: cfg.S3Region,
		})
		if err != nil {
			return nil, err
		}
		return &s3Backend{client: cl, bucket: cfg.S3Bucket}, nil
	default:
		return nil, fmt.Errorf("unknown storage backend %q (local|webdav|s3)", cfg.StorageBackend)
	}
}

// ---------- local filesystem ----------

type localBackend struct {
	dir string
}

func (b *localBackend) Name() string { return "local" }

// safeKey resolves key under dir and refuses traversal.
func (b *localBackend) path(key string) (string, error) {
	clean := filepath.Clean("/" + key)
	clean = strings.TrimPrefix(clean, string(filepath.Separator))
	full := filepath.Join(b.dir, clean)
	rel, err := filepath.Rel(b.dir, full)
	if err != nil || strings.HasPrefix(rel, "..") {
		return "", errors.New("invalid blob key")
	}
	return full, nil
}

func (b *localBackend) Put(_ context.Context, key string, r io.Reader, size int64, _ string) error {
	full, err := b.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(full), "put-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	n, err := io.Copy(tmp, r)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmpName)
		return err
	}
	if size >= 0 && n != size {
		os.Remove(tmpName)
		return fmt.Errorf("short write: %d != %d", n, size)
	}
	if err := os.Rename(tmpName, full); err != nil {
		// Windows: target exists
		_ = os.Remove(full)
		if err2 := os.Rename(tmpName, full); err2 != nil {
			os.Remove(tmpName)
			return err2
		}
	}
	return nil
}

func (b *localBackend) Open(_ context.Context, key string) (io.ReadCloser, error) {
	full, err := b.path(key)
	if err != nil {
		return nil, err
	}
	return os.Open(full)
}

func (b *localBackend) Delete(_ context.Context, key string) error {
	full, err := b.path(key)
	if err != nil {
		return err
	}
	err = os.Remove(full)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (b *localBackend) Health(_ context.Context) error {
	return os.MkdirAll(b.dir, 0o755)
}

// ---------- WebDAV (坚果云 / Nextcloud / 群晖 etc.) ----------

type webdavBackend struct {
	client *gowebdav.Client
	prefix string
}

func (b *webdavBackend) Name() string { return "webdav" }

func (b *webdavBackend) key(key string) string {
	if b.prefix == "" {
		return key
	}
	return b.prefix + "/" + key
}

func (b *webdavBackend) ensureParents(key string) {
	parts := strings.Split(key, "/")
	if len(parts) <= 1 {
		return
	}
	dir := strings.Join(parts[:len(parts)-1], "/")
	_ = b.client.MkdirAll(b.key(dir), 0o755)
}

func (b *webdavBackend) Put(ctx context.Context, key string, r io.Reader, _ int64, _ string) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	b.ensureParents(key)
	return b.client.Write(b.key(key), data, 0o644)
}

func (b *webdavBackend) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	return b.client.ReadStream(b.key(key))
}

func (b *webdavBackend) Delete(ctx context.Context, key string) error {
	err := b.client.Remove(b.key(key))
	if err != nil && strings.Contains(strings.ToLower(err.Error()), "not found") {
		return nil
	}
	return err
}

func (b *webdavBackend) Health(ctx context.Context) error {
	probe := ".iread-health-" + randomHex(4)
	b.ensureParents(probe)
	if err := b.client.Write(b.key(probe), []byte("ok"), 0o644); err != nil {
		return err
	}
	_ = b.client.Remove(b.key(probe))
	return nil
}

// ---------- S3 compatible (AWS / MinIO / R2 / 阿里云 OSS 等) ----------

type s3Backend struct {
	client *minio.Client
	bucket string
}

func (b *s3Backend) Name() string { return "s3" }

func (b *s3Backend) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error {
	opts := minio.PutObjectOptions{ContentType: contentType}
	_, err := b.client.PutObject(ctx, b.bucket, key, r, size, opts)
	return err
}

func (b *s3Backend) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	obj, err := b.client.GetObject(ctx, b.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	return obj, nil
}

func (b *s3Backend) Delete(ctx context.Context, key string) error {
	return b.client.RemoveObject(ctx, b.bucket, key, minio.RemoveObjectOptions{})
}

func (b *s3Backend) Health(ctx context.Context) error {
	exists, err := b.client.BucketExists(ctx, b.bucket)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("bucket %q does not exist", b.bucket)
	}
	probe := ".iread-health-" + randomHex(4)
	if _, err := b.client.PutObject(ctx, b.bucket, probe, bytes.NewReader([]byte("ok")), 2, minio.PutObjectOptions{}); err != nil {
		return err
	}
	_ = b.client.RemoveObject(ctx, b.bucket, probe, minio.RemoveObjectOptions{})
	return nil
}
