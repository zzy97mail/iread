package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// rangeBackend is an optional capability. Backends that cannot seek read the
// whole object through Open() and fall back to the existing cache path.
type rangeBackend interface {
	OpenRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error)
}

type storageReadMetrics struct {
	RangeRequests       atomic.Int64
	RangeDirectRequests atomic.Int64
	RangeDirectBytes    atomic.Int64
	RangeFallback       atomic.Int64
	RangeFallbackUnsup  atomic.Int64
	RangeFallbackError  atomic.Int64
	RangeFallbackMulti  atomic.Int64
	HeadRequests        atomic.Int64
	CacheHits           atomic.Int64
	CacheMisses         atomic.Int64
	FullDownloads       atomic.Int64
	FullDownloadBytes   atomic.Int64
	TicketRequests      atomic.Int64
	TicketDirect        atomic.Int64
	TicketProxy         atomic.Int64
	TicketPresignErrors atomic.Int64
}

func (m *storageReadMetrics) snapshot() map[string]int64 {
	return map[string]int64{
		"rangeRequests":            m.RangeRequests.Load(),
		"rangeDirectRequests":      m.RangeDirectRequests.Load(),
		"rangeDirectBytes":         m.RangeDirectBytes.Load(),
		"rangeFallback":            m.RangeFallback.Load(),
		"rangeFallbackUnsupported": m.RangeFallbackUnsup.Load(),
		"rangeFallbackError":       m.RangeFallbackError.Load(),
		"rangeFallbackMulti":       m.RangeFallbackMulti.Load(),
		"headRequests":             m.HeadRequests.Load(),
		"cacheHits":                m.CacheHits.Load(),
		"cacheMisses":              m.CacheMisses.Load(),
		"fullDownloads":            m.FullDownloads.Load(),
		"fullDownloadBytes":        m.FullDownloadBytes.Load(),
		"ticketRequests":           m.TicketRequests.Load(),
		"ticketDirect":             m.TicketDirect.Load(),
		"ticketProxy":              m.TicketProxy.Load(),
		"ticketPresignErrors":      m.TicketPresignErrors.Load(),
	}
}

type byteRange struct {
	start int64
	end   int64
}

var (
	errInvalidRange = errors.New("invalid range")
	errMultiRange   = errors.New("multiple ranges are not supported")
)

func blobETag(sha string) string {
	return `"` + sha + `"`
}

func ifRangeMatches(header, sha string) bool {
	header = strings.TrimSpace(header)
	if header == "" {
		return true
	}
	// Strong ETag comparison is sufficient for immutable content-addressed
	// blobs. A date-valued If-Range is intentionally ignored and falls back to
	// a full response rather than risking mixing versions.
	return header == blobETag(sha)
}

func parseSingleRange(header string, size int64) (byteRange, error) {
	if !strings.HasPrefix(header, "bytes=") {
		return byteRange{}, errInvalidRange
	}
	rest := strings.TrimSpace(strings.TrimPrefix(header, "bytes="))
	if rest == "" || strings.Contains(rest, ",") {
		if strings.Contains(rest, ",") {
			return byteRange{}, errMultiRange
		}
		return byteRange{}, errInvalidRange
	}
	parts := strings.SplitN(rest, "-", 2)
	if len(parts) != 2 {
		return byteRange{}, errInvalidRange
	}
	startText, endText := strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
	if startText == "" {
		suffix, err := strconv.ParseInt(endText, 10, 64)
		if err != nil || suffix <= 0 {
			return byteRange{}, errInvalidRange
		}
		if suffix > size {
			suffix = size
		}
		if suffix == 0 {
			return byteRange{}, errInvalidRange
		}
		return byteRange{start: size - suffix, end: size - 1}, nil
	}
	start, err := strconv.ParseInt(startText, 10, 64)
	if err != nil || start < 0 || start >= size {
		return byteRange{}, errInvalidRange
	}
	end := size - 1
	if endText != "" {
		end, err = strconv.ParseInt(endText, 10, 64)
		if err != nil || end < start {
			return byteRange{}, errInvalidRange
		}
		if end >= size {
			end = size - 1
		}
	}
	return byteRange{start: start, end: end}, nil
}

func writeRangeNotSatisfiable(w http.ResponseWriter, size int64) {
	w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
	writeErr(w, http.StatusRequestedRangeNotSatisfiable, "invalid_range", "请求的范围无效")
}

func (s *Server) setBlobReadHeaders(w http.ResponseWriter, meta BlobMeta, kind, name string, rangeCapable bool) {
	w.Header().Set("Content-Type", contentTypeFor(kind, name))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("ETag", blobETag(meta.Sha256))
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	w.Header().Set("Last-Modified", timeFromMillis(meta.CreatedAt).UTC().Format(http.TimeFormat))
	if rangeCapable {
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("X-IRead-Range", "direct")
	} else {
		w.Header().Set("Accept-Ranges", "none")
		w.Header().Set("X-IRead-Range", "fallback")
	}
}

func (s *Server) serveRemoteRange(w http.ResponseWriter, r *http.Request, backend rangeBackend, key string, meta BlobMeta, requested byteRange) bool {
	length := requested.end - requested.start + 1
	rc, err := backend.OpenRange(r.Context(), key, requested.start, length)
	if err != nil {
		s.readMetrics.RangeFallbackError.Add(1)
		return false
	}
	defer rc.Close()
	s.readMetrics.RangeDirectRequests.Add(1)
	s.readMetrics.RangeDirectBytes.Add(length)
	s.readMetrics.CacheMisses.Add(1)
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", requested.start, requested.end, meta.Size))
	w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
	w.WriteHeader(http.StatusPartialContent)
	if _, err := io.CopyN(w, rc, length); err != nil {
		// Headers are already committed; the client can retry the range.
		return true
	}
	return true
}

// timeFromMillis is defined in a small helper rather than importing time in
// every file that already has a timestamp from the store.
func timeFromMillis(ms int64) time.Time {
	return time.UnixMilli(ms)
}
