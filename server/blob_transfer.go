package main

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

const blobDownloadTicketTTL = 15 * time.Minute

// handleBlobDownloadTicket issues either a short-lived S3 presigned GET URL or
// an explicit proxy instruction. The signed URL is never logged or persisted.
func (s *Server) handleBlobDownloadTicket(w http.ResponseWriter, r *http.Request, u *UserRow, meta BlobMeta, kind, key string, backend BlobBackend) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	s.readMetrics.TicketRequests.Add(1)
	w.Header().Set("Cache-Control", "no-store")
	backendID := meta.BackendID
	if strings.TrimSpace(backendID) == "" {
		backendID = s.activeBackendID
	}
	row, err := s.store.storageBackendRow(backendID)
	if err != nil || row == nil {
		writeErr(w, http.StatusInternalServerError, "storage_error", "读取存储后端失败")
		return
	}
	// Ticket issuance re-checks the user and blob ownership; requireAuth is
	// already applied to this route, but the owner check is done by the caller.
	if u.Disabled {
		writeErr(w, http.StatusUnauthorized, "unauthorized", "请先登录")
		return
	}
	rangeCapable := false
	if _, ok := backend.(rangeBackend); ok {
		rangeCapable = true
	}
	proxyResponse := func(reason string) {
		s.readMetrics.TicketProxy.Add(1)
		response := map[string]any{
			"transfer": "proxy", "method": "GET", "url": "", "expiresAt": int64(0),
			"size": meta.Size, "etag": blobETag(meta.Sha256), "range": rangeCapable,
		}
		if reason != "" {
			response["reason"] = reason
		}
		writeJSON(w, http.StatusOK, response)
	}
	if row.Kind != "s3" || normalizeAccessMode(row.AccessMode) != "direct" || !row.PresignEnabled {
		proxyResponse("")
		return
	}
	s3, ok := backend.(*s3Backend)
	if !ok {
		proxyResponse("backend_unavailable")
		return
	}
	url, err := s3.PresignGet(r.Context(), key, blobDownloadTicketTTL)
	if err != nil || url == "" {
		s.readMetrics.TicketPresignErrors.Add(1)
		proxyResponse("presign_failed")
		return
	}
	s.readMetrics.TicketDirect.Add(1)
	expiresAt := time.Now().Add(blobDownloadTicketTTL).UnixMilli()
	// Do not include the signed URL in audit details.
	s.store.audit(&u.ID, u.Username, "blob_download_ticket_direct", fmt.Sprintf("%s %s", meta.ID, row.ID))
	writeJSON(w, http.StatusOK, map[string]any{
		"transfer": "direct", "method": "GET", "url": url, "expiresAt": expiresAt,
		"size": meta.Size, "etag": blobETag(meta.Sha256), "range": true,
	})
}
