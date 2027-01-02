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
	"time"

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

type StorageBackendConfig struct {
	LocalDir     string `json:"localDir,omitempty"`
	WebDAVURL    string `json:"webdavUrl,omitempty"`
	WebDAVUser   string `json:"webdavUser,omitempty"`
	WebDAVPass   string `json:"webdavPass,omitempty"`
	WebDAVPrefix string `json:"webdavPrefix,omitempty"`
	S3Endpoint   string `json:"s3Endpoint,omitempty"`
	S3Bucket     string `json:"s3Bucket,omitempty"`
	S3AccessKey  string `json:"s3AccessKey,omitempty"`
	S3SecretKey  string `json:"s3SecretKey,omitempty"`
	S3Region     string `json:"s3Region,omitempty"`
	S3UseSSL     bool   `json:"s3UseSSL,omitempty"`
}

func newBlobBackend(cfg *Config, _ *Store) (BlobBackend, error) {
	c := StorageBackendConfig{
		WebDAVURL: cfg.WebDAVBaseURL, WebDAVUser: cfg.WebDAVUser, WebDAVPass: cfg.WebDAVPass, WebDAVPrefix: cfg.WebDAVPrefix,
		S3Endpoint: cfg.S3Endpoint, S3Bucket: cfg.S3Bucket, S3AccessKey: cfg.S3AccessKey, S3SecretKey: cfg.S3SecretKey,
		S3Region: cfg.S3Region, S3UseSSL: cfg.S3UseSSL,
	}
	return newBlobBackendFor(cfg.StorageBackend, cfg.StorageLocalDir, c)
}

func effectiveLocalDir(cfg StorageBackendConfig, fallback string) string {
	if strings.TrimSpace(cfg.LocalDir) != "" {
		return filepath.Clean(cfg.LocalDir)
	}
	if strings.TrimSpace(fallback) == "" {
		return ""
	}
	return filepath.Clean(fallback)
}

// normalizeLocalDir accepts an absolute directory, or empty to keep the
// legacy usersRoot behavior for local backends.
func normalizeLocalDir(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	if !filepath.IsAbs(raw) {
		return "", errors.New("本地存储目录必须是绝对路径")
	}
	return filepath.Clean(raw), nil
}

func newBlobBackendFor(kind, localDir string, cfg StorageBackendConfig) (BlobBackend, error) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "local":
		root := effectiveLocalDir(cfg, localDir)
		if root == "" {
			return nil, errors.New("local storage needs a directory")
		}
		if err := os.MkdirAll(root, 0o755); err != nil {
			return nil, err
		}
		return &localBackend{dir: root}, nil
	case "webdav":
		if cfg.WebDAVURL == "" {
			return nil, errors.New("WebDAV 需要填写 URL")
		}
		c := gowebdav.NewClient(cfg.WebDAVURL, cfg.WebDAVUser, cfg.WebDAVPass)
		prefix := strings.Trim(cfg.WebDAVPrefix, "/")
		if prefix != "" {
			_ = c.MkdirAll(prefix, 0o755)
		}
		_ = c.Connect()
		return &webdavBackend{client: c, prefix: prefix}, nil
	case "s3":
		if cfg.S3Endpoint == "" || cfg.S3Bucket == "" {
			return nil, errors.New("S3 需要填写 endpoint 和 bucket")
		}
		region := cfg.S3Region
		if region == "" {
			region = "us-east-1"
		}
		cl, err := minio.New(cfg.S3Endpoint, &minio.Options{
			Creds:  credentials.NewStaticV4(cfg.S3AccessKey, cfg.S3SecretKey, ""),
			Secure: cfg.S3UseSSL,
			Region: region,
		})
		if err != nil {
			return nil, err
		}
		return &s3Backend{client: cl, bucket: cfg.S3Bucket}, nil
	default:
		return nil, fmt.Errorf("unknown storage backend %q (local|webdav|s3)", kind)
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

// OpenRange returns only the requested local byte range. The file remains
// open for the lifetime of the returned reader.
func (b *localBackend) OpenRange(_ context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	full, err := b.path(key)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(full)
	if err != nil {
		return nil, err
	}
	return &rangeReadCloser{reader: io.NewSectionReader(f, offset, length), closer: f}, nil
}

type rangeReadCloser struct {
	reader *io.SectionReader
	closer io.Closer
}

func (r *rangeReadCloser) Read(p []byte) (int, error) { return r.reader.Read(p) }
func (r *rangeReadCloser) Close() error               { return r.closer.Close() }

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
	if err := os.MkdirAll(b.dir, 0o755); err != nil {
		return err
	}
	// A directory can exist but still be read-only. Verify that the service
	// can actually create and remove a small file before accepting it as a
	// local storage root.
	f, err := os.CreateTemp(b.dir, ".iread-health-*")
	if err != nil {
		return err
	}
	name := f.Name()
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return err
	}
	if err := os.Remove(name); err != nil {
		return err
	}
	return nil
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

// OpenRange asks WebDAV for a byte range. gowebdav emulates the range when a
// server ignores Range, so correctness is preserved even if efficiency differs.
func (b *webdavBackend) OpenRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	return b.client.ReadStreamRange(b.key(key), offset, length)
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
	path := b.key(probe)
	if err := b.client.Write(path, []byte("ok"), 0o644); err != nil {
		return err
	}
	defer func() { _ = b.client.Remove(path) }()
	data, err := b.client.Read(path)
	if err != nil {
		return err
	}
	if string(data) != "ok" {
		return errors.New("WebDAV 健康检查读回内容不一致")
	}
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

// PresignGet creates a short-lived URL for a single object. It signs locally
// and does not contact the S3 endpoint.
func (b *s3Backend) PresignGet(ctx context.Context, key string, expires time.Duration) (string, error) {
	u, err := b.client.PresignedGetObject(ctx, b.bucket, key, expires, nil)
	if err != nil {
		return "", err
	}
	return u.String(), nil
}

// OpenRange requests only [offset, offset+length) from S3.
func (b *s3Backend) OpenRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	opts := minio.GetObjectOptions{}
	if err := opts.SetRange(offset, offset+length-1); err != nil {
		return nil, err
	}
	obj, err := b.client.GetObject(ctx, b.bucket, key, opts)
	if err != nil {
		return nil, err
	}
	return obj, nil
}

// PutMultipart uploads a local temporary file using explicit S3 multipart
// parts. Every failure aborts the upload so a partially written object is
// never visible in the bucket.
func (b *s3Backend) PutMultipart(ctx context.Context, key string, file *os.File, size int64, contentType string) error {
	core := minio.Core{Client: b.client}
	opts := minio.PutObjectOptions{ContentType: contentType}
	uploadID, err := core.NewMultipartUpload(ctx, b.bucket, key, opts)
	if err != nil {
		return err
	}
	partSize := int64(8 << 20)
	parts := make([]minio.CompletePart, 0, int((size+partSize-1)/partSize))
	for offset, partNumber := int64(0), 1; offset < size; offset, partNumber = offset+partSize, partNumber+1 {
		length := size - offset
		if length > partSize {
			length = partSize
		}
		reader := io.NewSectionReader(file, offset, length)
		part, partErr := core.PutObjectPart(ctx, b.bucket, key, uploadID, partNumber, reader, length, minio.PutObjectPartOptions{})
		if partErr != nil {
			_ = core.AbortMultipartUpload(ctx, b.bucket, key, uploadID)
			return partErr
		}
		parts = append(parts, minio.CompletePart{PartNumber: part.PartNumber, ETag: part.ETag})
	}
	if _, err := core.CompleteMultipartUpload(ctx, b.bucket, key, uploadID, parts, opts); err != nil {
		_ = core.AbortMultipartUpload(ctx, b.bucket, key, uploadID)
		return err
	}
	return nil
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
	defer func() { _ = b.client.RemoveObject(ctx, b.bucket, probe, minio.RemoveObjectOptions{}) }()
	obj, err := b.client.GetObject(ctx, b.bucket, probe, minio.GetObjectOptions{})
	if err != nil {
		return err
	}
	data, readErr := io.ReadAll(obj)
	closeErr := obj.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	if string(data) != "ok" {
		return errors.New("S3 健康检查读回内容不一致")
	}
	return nil
}
