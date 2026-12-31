package main

import (
	"errors"
	"fmt"
	"strings"
)

func (s *Server) blobBackendFor(backendID string) (BlobBackend, error) {
	if strings.TrimSpace(backendID) == "" {
		backendID = s.activeBackendID
	}
	if backendID == "" {
		if s.blobs != nil {
			return s.blobs, nil
		}
		return nil, errors.New("no active storage backend")
	}
	s.blobPoolMu.Lock()
	defer s.blobPoolMu.Unlock()
	if s.blobPool == nil {
		s.blobPool = map[string]BlobBackend{}
	}
	if be, ok := s.blobPool[backendID]; ok && be != nil {
		return be, nil
	}
	row, err := s.store.storageBackendRow(backendID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, fmt.Errorf("storage backend %q not found", backendID)
	}
	cfg, err := decryptStorageConfig(s.configKey, row.ConfigEnc)
	if err != nil {
		return nil, err
	}
	be, err := newBlobBackendFor(row.Kind, s.files.Root(), cfg)
	if err != nil {
		return nil, err
	}
	s.blobPool[backendID] = be
	return be, nil
}

func (s *Server) invalidateBlobBackend(backendID string) {
	s.blobPoolMu.Lock()
	delete(s.blobPool, backendID)
	s.blobPoolMu.Unlock()
}

func (s *Server) storageBlobKeyFor(backendID string, uid int64, kind, sha string) (string, error) {
	if strings.TrimSpace(backendID) == "" {
		backendID = s.activeBackendID
	}
	if backendID == "" {
		if s.cfg != nil && s.cfg.StorageBackend != "" && !strings.EqualFold(s.cfg.StorageBackend, "local") {
			return legacyBlobKey(uid, kind, sha), nil
		}
		return blobKey(uid, kind, sha), nil
	}
	row, err := s.store.storageBackendRow(backendID)
	if err != nil {
		return "", err
	}
	if row == nil {
		return "", fmt.Errorf("storage backend %q not found", backendID)
	}
	if row.Kind == "local" {
		return blobKey(uid, kind, sha), nil
	}
	return legacyBlobKey(uid, kind, sha), nil
}
