import { getDeviceId } from './util';
import type { UserInfo } from '../types';

const TOKEN_KEY = 'iread.token';
const SESSION_KEY = 'iread.offline-user';

export function rememberAccount(user: UserInfo) {
  if (user.mustChangePassword) {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(SESSION_KEY);
  } else {
    const snapshot = JSON.stringify({ user, expires: Date.now() + 86400000 });
    sessionStorage.setItem(SESSION_KEY, snapshot);
    localStorage.setItem(SESSION_KEY, snapshot);
  }
}

/** Local account snapshot for the instant first paint. It is only used to open the local database while /me is verified in the background. */
export function bootAccount(): UserInfo | null {
  if (!getToken()) return null;
  try {
    const { user } = JSON.parse(localStorage.getItem(SESSION_KEY) || sessionStorage.getItem(SESSION_KEY) || '{}');
    if (Number.isSafeInteger(user?.id) && user.id > 0 && !user.mustChangePassword) {
      return { ...user, isAdmin: false };
    }
  } catch { /* The background /me check will recover from a corrupt snapshot. */ }
  return null;
}

export function offlineAccount(): UserInfo | null {
  if (!getToken()) return null;
  try {
    const { user, expires } = JSON.parse(localStorage.getItem(SESSION_KEY) || sessionStorage.getItem(SESSION_KEY) || '{}');
    if (expires > Date.now() && Number.isSafeInteger(user?.id) && user.id > 0 && !user.mustChangePassword) {
      return { ...user, isAdmin: false };
    }
  } catch { /* Invalid or missing session snapshot. */ }
  return null;
}

export function getToken(): string {
  const local = localStorage.getItem(TOKEN_KEY);
  if (local) return local;
  const legacy = sessionStorage.getItem(TOKEN_KEY) || '';
  // Migrate tabs already signed in under the old session-only build.
  if (legacy) localStorage.setItem(TOKEN_KEY, legacy);
  return legacy;
}
export function setToken(token: string) {
  sessionStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(SESSION_KEY);
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
  }
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseError(res: Response): Promise<ApiError> {
  let code = 'error';
  let message = `请求失败 (${res.status})`;
  try {
    const data = await res.json();
    code = data.error || code;
    message = data.message || message;
  } catch {
    /* ignore */
  }
  return new ApiError(res.status, code, message);
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Device-Id', getDeviceId());
  headers.set('X-Device-Platform', detectPlatform());
  headers.set('X-Device-Name', detectDeviceName());
  let res: Response;
  try {
    res = await fetch('/api' + path, { signal: AbortSignal.timeout(30000), ...init, headers });
  } catch {
    throw new ApiError(0, 'network', '无法连接服务器，请检查网络或服务器地址');
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Lightweight server probe used before starting a possibly long sync. */
export async function pingServer(timeoutMs = 3000): Promise<boolean> {
  try {
    const res = await fetch('/api/health', { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  }
}

export function detectPlatform(): string {
  return /Android/i.test(navigator.userAgent) ? 'android' : /Linux/i.test(navigator.userAgent) ? 'linux' : /Windows/i.test(navigator.userAgent) ? 'windows' : 'web';
}
export function detectDeviceName(): string {
  const ua = navigator.userAgent;
  const m = ua.match(/Android[^;]*;\s*([^)]+?)(?:\s+Build|\))/i);
  if (m) return m[1].trim().slice(0, 40);
  return detectPlatform() + '-' + (navigator.platform || 'web');
}

// ---------- auth ----------
export interface AuthResult {
  token: string;
  user: import('../types').UserInfo;
}

export function login(username: string, password: string) {
  return request<AuthResult>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password, deviceId: getDeviceId(), deviceName: detectDeviceName(), platform: detectPlatform() }),
  });
}

export function register(username: string, password: string) {
  return request<AuthResult>('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password, deviceId: getDeviceId(), deviceName: detectDeviceName(), platform: detectPlatform() }),
  });
}

export function logout() {
  return request<{ ok: boolean }>('/auth/logout', { method: 'POST' });
}

export function fetchMe() {
  return request<UserInfo>('/me', { signal: AbortSignal.timeout(5000) });
}

export function changePassword(current: string, next: string) {
  return request<{ ok: boolean }>('/me/password', { method: 'POST', body: JSON.stringify({ current, new: next }) });
}

export function deleteAccount(password: string) {
  return request<{ ok: boolean }>('/me', { method: 'DELETE', body: JSON.stringify({ password }) });
}

export interface SessionInfo {
  deviceId: string;
  name: string;
  platform: string;
  lastSeenAt: number;
  createdAt: number;
  expiresAt: number;
  sessions: number;
  current: boolean;
}

export function listSessions() {
  return request<{ sessions: SessionInfo[]; currentDeviceId: string }>('/me/sessions');
}

export function revokeSession(deviceId: string) {
  return request<{ ok: boolean; revoked: number }>('/me/sessions', { method: 'DELETE', body: JSON.stringify({ deviceId }) });
}

export function revokeOtherSessions() {
  return request<{ ok: boolean; revoked: number }>('/me/sessions', { method: 'DELETE', body: JSON.stringify({ others: true }) });
}

// ---------- sync ----------
export interface SyncChange {
  seq?: number;
  kind: string;
  id: string;
  hlc: string;
  deleted?: boolean;
  data?: unknown;
  updatedAt?: number;
}

export interface RejectedSyncChange extends SyncChange {
  reason: string;
}

export function pull(since: number, limit = 500) {
  return request<{ seq: number; now: number; changes: SyncChange[]; hasMore: boolean; snapshotRequired?: boolean }>(
    `/sync/pull?since=${since}&limit=${limit}`,
  );
}

export function pullSnapshot(afterKind: string, afterId: string, limit = 500) {
  return request<{ changes: SyncChange[]; hasMore: boolean; nextKind: string; nextId: string }>(
    `/sync/snapshot?limit=${limit}&afterKind=${encodeURIComponent(afterKind)}&afterId=${encodeURIComponent(afterId)}`,
  );
}

export function push(deviceId: string, changes: SyncChange[]) {
  return request<{ seq: number; applied: number; seqs: Record<string, number>; rejected: RejectedSyncChange[] }>(
    '/sync/push',
    { method: 'POST', body: JSON.stringify({ deviceId, changes }) },
  );
}

// ---------- blobs ----------
export interface BlobMeta {
  id: string;
  name: string;
  kind: string;
  sha256: string;
  size: number;
  createdAt: number;
}

export function listBlobs() {
  return request<{ blobs: BlobMeta[]; used: number; quota: number }>('/blobs');
}

export interface UploadSession {
  uploadId: string;
  received: number;
  chunkSize: number;
  expiresAt: number;
  kind?: string;
  name?: string;
  size?: number;
  sha256?: string;
  status?: string;
  reservedBytes?: number;
}

export interface UploadBlobOptions {
  sha256?: string;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  onSession?: (uploadId: string) => void;
}

function mergeSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  const any = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return any ? any([signal, timeout]) : signal;
}

function uploadBlobLegacy(file: Blob, name: string, kind: 'book' | 'font'): Promise<{ blob: BlobMeta; duplicate?: boolean }> {
  const token = getToken();
  const idleTimeout = 30_000;
  const responseTimeout = 5 * 60_000;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer: number | undefined;
    let settled = false;
    const clear = () => { if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; } };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clear();
      fn();
    };
    const arm = (ms: number, message: string) => {
      clear();
      timer = window.setTimeout(() => {
        xhr.abort();
        finish(() => reject(new ApiError(0, 'timeout', message)));
      }, ms);
    };
    xhr.open('POST', `/api/blobs?name=${encodeURIComponent(name)}&kind=${kind}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Device-Id', getDeviceId());
    xhr.upload.onprogress = () => { if (!settled) arm(idleTimeout, '上传超时，请检查网络后重试'); };
    xhr.upload.onload = () => { if (!settled) arm(responseTimeout, '服务器处理上传超时，请稍后重试'); };
    xhr.onload = () => {
      if (settled) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try { finish(() => resolve(JSON.parse(xhr.responseText))); }
        catch { finish(() => reject(new ApiError(xhr.status, 'error', '服务器返回了无法解析的内容'))); }
        return;
      }
      let code = 'error';
      let message = `请求失败 (${xhr.status})`;
      try {
        const data = JSON.parse(xhr.responseText);
        code = data.error || code;
        message = data.message || message;
      } catch { /* keep the generic error */ }
      finish(() => reject(new ApiError(xhr.status, code, message)));
    };
    xhr.onerror = () => finish(() => reject(new ApiError(0, 'network', '无法连接服务器，请检查网络或服务器地址')));
    xhr.onabort = () => finish(() => reject(new ApiError(0, 'timeout', '上传超时，请检查网络后重试')));
    arm(idleTimeout, '上传超时，请检查网络后重试');
    xhr.send(file);
  });
}

function putUploadChunk(
  uploadId: string, offset: number, chunk: Blob, onChunkProgress?: (loaded: number) => void, signal?: AbortSignal,
): Promise<{ received: number }> {
  const token = getToken();
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer: number | undefined;
    let settled = false;
    const clear = () => { if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; } };
    const cleanup = () => {
      clear();
      signal?.removeEventListener('abort', abort);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const abort = () => {
      xhr.abort();
      finish(() => reject(new DOMException('上传已取消', 'AbortError')));
    };
    const arm = (ms: number, message: string) => {
      clear();
      timer = window.setTimeout(() => {
        xhr.abort();
        finish(() => reject(new ApiError(0, 'timeout', message)));
      }, ms);
    };
    if (signal?.aborted) {
      reject(new DOMException('上传已取消', 'AbortError'));
      return;
    }
    xhr.open('PUT', `/api/uploads/${encodeURIComponent(uploadId)}?offset=${offset}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Device-Id', getDeviceId());
    xhr.upload.onprogress = event => {
      if (settled) return;
      arm(30_000, '上传分块超时，请检查网络后重试');
      onChunkProgress?.(event.loaded);
    };
    xhr.upload.onload = () => { if (!settled) arm(5 * 60_000, '服务器处理分块超时，请稍后重试'); };
    xhr.onload = () => {
      if (settled) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText) as { received: number };
          finish(() => resolve({ received: data.received }));
        } catch {
          finish(() => reject(new ApiError(xhr.status, 'error', '服务器返回了无法解析的内容')));
        }
        return;
      }
      let code = 'error';
      let message = `请求失败 (${xhr.status})`;
      try {
        const data = JSON.parse(xhr.responseText);
        code = data.error || code;
        message = data.message || message;
      } catch { /* keep the generic error */ }
      finish(() => reject(new ApiError(xhr.status, code, message)));
    };
    xhr.onerror = () => finish(() => reject(new ApiError(0, 'network', '无法连接服务器，请检查网络或服务器地址')));
    xhr.onabort = () => finish(() => reject(new ApiError(0, 'timeout', '上传分块超时，请检查网络后重试')));
    signal?.addEventListener('abort', abort, { once: true });
    arm(30_000, '上传分块超时，请检查网络后重试');
    xhr.send(chunk);
  });
}

async function uploadBlobSession(
  file: Blob, name: string, kind: 'book' | 'font', options: UploadBlobOptions & { sha256: string },
): Promise<{ blob: BlobMeta; duplicate?: boolean }> {
  const total = file.size;
  const requestBody = { kind, name, size: total, sha256: options.sha256.toLowerCase() };
  let created: UploadSession & { blob?: BlobMeta; duplicate?: boolean };
  try {
    created = await request<UploadSession & { blob?: BlobMeta; duplicate?: boolean }>('/uploads', {
      method: 'POST', body: JSON.stringify(requestBody), signal: mergeSignal(options.signal, 30_000),
    });
  } catch (error) {
    // Keep compatibility with older servers until all devices are upgraded.
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) return uploadBlobLegacy(file, name, kind);
    throw error;
  }
  if (created.blob) return { blob: created.blob, duplicate: true };
  let uploadId = created.uploadId;
  let received = created.received ?? 0;
  let chunkSize = created.chunkSize || 4 * 1024 * 1024;
  let attempts = 0;
  options.onSession?.(uploadId);
  options.onProgress?.(received, total);
  for (;;) {
    try {
      while (received < total) {
        const end = Math.min(total, received + chunkSize);
        const chunk = file.slice(received, end);
        const chunkOffset = received;
        const result = await putUploadChunk(
          uploadId, chunkOffset, chunk,
          loaded => options.onProgress?.(Math.min(total, chunkOffset + loaded), total),
          options.signal,
        );
        received = result.received;
        options.onProgress?.(received, total);
      }
      return await request<{ blob: BlobMeta; duplicate?: boolean }>(`/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST', signal: mergeSignal(options.signal, 5 * 60_000),
      });
    } catch (error) {
      if (options.signal?.aborted) throw new DOMException('上传已取消', 'AbortError');
      if (error instanceof ApiError && (error.status === 409 || error.status === 410) && attempts < 2) {
        attempts++;
        const current = await request<{ upload: UploadSession }>(`/uploads/${encodeURIComponent(uploadId)}`, {
          signal: mergeSignal(options.signal, 30_000),
        }).catch(() => null);
        if (current?.upload?.status === 'open') {
          uploadId = current.upload.uploadId;
          received = current.upload.received;
          chunkSize = current.upload.chunkSize || chunkSize;
          continue;
        }
        const fresh = await request<UploadSession & { blob?: BlobMeta; duplicate?: boolean }>('/uploads', {
          method: 'POST', body: JSON.stringify(requestBody), signal: mergeSignal(options.signal, 30_000),
        });
        if (fresh.blob) return { blob: fresh.blob, duplicate: true };
        uploadId = fresh.uploadId;
        received = fresh.received ?? 0;
        chunkSize = fresh.chunkSize || chunkSize;
        options.onSession?.(uploadId);
        continue;
      }
      throw error;
    }
  }
}

export function uploadBlob(
  file: Blob, name: string, kind: 'book' | 'font' = 'book', options: UploadBlobOptions = {},
): Promise<{ blob: BlobMeta; duplicate?: boolean }> {
  if (options.sha256) return uploadBlobSession(file, name, kind, options as UploadBlobOptions & { sha256: string });
  return uploadBlobLegacy(file, name, kind);
}

export function deleteUpload(id: string) {
  return request<{ ok: boolean }>(`/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function deleteBlob(id: string) {
  return request<{ ok: boolean }>(`/blobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function downloadBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  const token = getToken();
  const res = await fetch(`/api/blobs/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId() },
    signal: mergeSignal(signal, 120000),
  });
  if (!res.ok) throw await parseError(res);
  return res.blob();
}

export interface BlobDownloadTicket {
  transfer: 'proxy' | 'direct';
  method?: string;
  url?: string;
  expiresAt: number;
  size: number;
  etag?: string;
  range: boolean;
  reason?: string;
}

export async function blobDownloadTicket(id: string, signal?: AbortSignal): Promise<BlobDownloadTicket> {
  return request<BlobDownloadTicket>(`/blobs/${encodeURIComponent(id)}/download-ticket`, {
    method: 'POST', signal: mergeSignal(signal, 30000),
  });
}

export class DirectRangeError extends Error {
  constructor() {
    super('直连范围读取失败');
    this.name = 'DirectRangeError';
  }
}

/** Fetch a byte range directly from a short-lived presigned URL. */
export async function readBlobRangeUrl(
  url: string, start: number, end: number, signal?: AbortSignal,
): Promise<Uint8Array> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    cache: 'no-store',
    signal: mergeSignal(signal, 30000),
  });
  if (res.status !== 206) {
    await res.body?.cancel().catch(() => undefined);
    throw new DirectRangeError();
  }
  const contentRange = res.headers.get('Content-Range') || '';
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
  if (!match || Number(match[1]) !== start || Number(match[2]) !== end) {
    await res.body?.cancel().catch(() => undefined);
    throw new DirectRangeError();
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.byteLength !== end - start + 1) throw new DirectRangeError();
  return data;
}

export class RangeUnsupportedError extends Error {
  constructor() {
    super('服务器不支持范围读取');
    this.name = 'RangeUnsupportedError';
  }
}

export interface BlobHeadInfo {
  size: number;
  acceptRanges: boolean;
  directRange: boolean;
  etag: string;
}

export async function headBlob(id: string, signal?: AbortSignal): Promise<BlobHeadInfo> {
  const token = getToken();
  const res = await fetch(`/api/blobs/${encodeURIComponent(id)}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId() },
    signal: mergeSignal(signal, 30000),
  });
  if (!res.ok) throw await parseError(res);
  return {
    size: Number(res.headers.get('Content-Length') || 0),
    acceptRanges: (res.headers.get('Accept-Ranges') || '').toLowerCase().includes('bytes'),
    directRange: (res.headers.get('X-IRead-Range') || '').toLowerCase() === 'direct',
    etag: res.headers.get('ETag') || '',
  };
}

/** Read one inclusive byte range. A 200 response is rejected instead of
 * accidentally treating the whole book as a small range. */
export async function readBlobRange(
  id: string, start: number, end: number, signal?: AbortSignal, etag?: string,
): Promise<Uint8Array> {
  const token = getToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-Device-Id': getDeviceId(),
    Range: `bytes=${start}-${end}`,
  };
  if (etag) headers['If-Range'] = etag;
  const res = await fetch(`/api/blobs/${encodeURIComponent(id)}`, {
    headers,
    signal: mergeSignal(signal, 30000),
  });
  if (res.status === 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new RangeUnsupportedError();
  }
  if (!res.ok) throw await parseError(res);
  if (res.status !== 206) throw new ApiError(res.status, 'range_error', '服务器返回了非范围响应');
  const contentRange = res.headers.get('Content-Range') || '';
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
  if (!match || Number(match[1]) !== start || Number(match[2]) !== end) {
    await res.body?.cancel().catch(() => undefined);
    throw new ApiError(res.status, 'range_error', '服务器返回的范围与请求不一致');
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.byteLength !== end - start + 1) {
    throw new ApiError(res.status, 'range_error', '范围内容长度不一致');
  }
  return data;
}

export function fetchSettings() {
  return request<import('../types').ServerSettings>('/settings');
}

// ---------- admin ----------
export interface AdminStats {
  users: number;
  activeUsers7d: number;
  blobs: number;
  storageUsed: number;
  devices: number;
  items: number;
  annotations: number;
  uploads14d: { day: string; uploads: number; bytes: number }[];
  serverTime: number;
}
export interface AdminUser {
  id: number; username: string; isAdmin: boolean; disabled: boolean;
  quotaBytes: number; usedBytes: number; mustChangePassword: boolean;
  createdAt: number; lastSeenAt: number; deviceCount: number; bookCount: number;
}
export function adminStats() { return request<AdminStats>('/admin/stats'); }
export function adminUsers() { return request<{ users: AdminUser[] }>('/admin/users'); }
export function adminCreateUser(username: string, password: string, quotaGB: number, isAdmin: boolean) {
  return request<{ id: number; username: string; password?: string }>('/admin/users', {
    method: 'POST', body: JSON.stringify({ username, password, quotaGB, isAdmin }),
  });
}
export function adminPatchUser(id: number, patch: { disabled?: boolean; isAdmin?: boolean; quotaGB?: number }) {
  return request<{ ok: boolean }>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}
export function adminDeleteUser(id: number) { return request<{ ok: boolean }>(`/admin/users/${id}`, { method: 'DELETE' }); }
export function adminResetPassword(id: number) { return request<{ password: string }>(`/admin/users/${id}/reset-password`, { method: 'POST' }); }
export function adminUserDevices(id: number) {
  return request<{ devices: { deviceId: string; name: string; platform: string; lastSeenAt: number }[] }>(`/admin/users/${id}/devices`);
}
export function adminSettings() { return request<{ allowRegister: boolean; defaultQuotaGB: number }>('/admin/settings'); }
export function adminSetSettings(patch: { allowRegister?: boolean }) {
  return request<{ ok: boolean }>('/admin/settings', { method: 'PATCH', body: JSON.stringify(patch) });
}
export function adminStorage() {
  return request<Record<string, unknown>>('/admin/storage');
}
export function adminStorageTest() { return request<{ ok: boolean; error?: string }>('/admin/storage/test', { method: 'POST' }); }
export interface StorageBackend {
  id: string; kind: 'local' | 'webdav' | 's3'; name: string; active: boolean;
  accessMode: 'proxy' | 'direct'; presignEnabled: boolean;
  createdAt: number; updatedAt: number;
  config: {
    localDir?: string; localDirEffective?: string;
    webdavUrl?: string; webdavUser?: string; webdavPrefix?: string; webdavPassSet?: boolean;
    s3Endpoint?: string; s3Bucket?: string; s3Region?: string; s3UseSSL?: boolean;
    s3AccessKey?: string; s3SecretKeySet?: boolean;
  };
}
export interface StorageJob {
  id: string; kind: string; state: 'running' | 'paused' | 'failed' | 'done' | 'canceled';
  sourceId?: string; targetId?: string; total: number; done: number; failed: number;
  bytesTotal: number; bytesDone: number; error?: string; createdAt: number; updatedAt: number; finishedAt?: number;
}
export function adminStorageBackends() { return request<{ backends: StorageBackend[]; activeId: string }>('/admin/storage/backends'); }
export function adminCreateStorageBackend(input: { kind: string; name: string; config: Record<string, unknown>; accessMode?: 'proxy' | 'direct'; presignEnabled?: boolean }) {
  return request<{ backend: StorageBackend }>('/admin/storage/backends', { method: 'POST', body: JSON.stringify(input) });
}
export function adminUpdateStorageBackend(id: string, input: { kind: string; name: string; config: Record<string, unknown>; accessMode?: 'proxy' | 'direct'; presignEnabled?: boolean }) {
  return request<{ backend: StorageBackend }>(`/admin/storage/backends/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) });
}
export function adminDeleteStorageBackend(id: string) {
  return request<{ ok: boolean }>(`/admin/storage/backends/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export function adminTestStorageBackend(id: string) {
  return request<{ ok: boolean; error?: string }>(`/admin/storage/backends/${encodeURIComponent(id)}/test`, { method: 'POST' });
}
export function adminActivateStorageBackend(id: string) {
  return request<{ ok: boolean; activeId: string }>(`/admin/storage/backends/${encodeURIComponent(id)}/activate`, { method: 'POST' });
}
export function adminStorageJobs() { return request<{ jobs: StorageJob[]; busy: boolean }>('/admin/storage/jobs'); }
export function adminStartStorageJob(kind: string, targetId: string) {
  return request<{ job: StorageJob }>('/admin/storage/jobs', { method: 'POST', body: JSON.stringify({ kind, targetId }) });
}
export function adminStorageJobAction(id: string, action: 'pause' | 'resume' | 'cancel') {
  return request<{ job: StorageJob }>(`/admin/storage/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
}
export interface OldBackendCopy {
  id: number; blobId: string; sourceBackendId: string; sourceKey: string; targetBackendId: string;
  size: number; migratedAt: number; cleanupAfter: number; state: string; lastError?: string;
}
export interface OldBackendCopyReport {
  backendId: string; name: string; kind: string;
  pendingCount: number; pendingBytes: number; failedCount: number; failedBytes: number;
  eligibleCount: number; eligibleBytes: number; invalidatedCount: number;
  oldestMigratedAt: number; nextEligibleAt: number;
}
export interface OldBackendCopiesResponse {
  now: number; graceDays: number; backends: OldBackendCopyReport[]; preview: OldBackendCopy[];
}
export function adminOldBackendCopies() { return request<OldBackendCopiesResponse>('/admin/storage/old-copies'); }
export function adminCleanupOldBackend(sourceBackendId?: string) {
  return request<{ job: StorageJob }>('/admin/storage/old-copies/cleanup', {
    method: 'POST', body: JSON.stringify(sourceBackendId ? { sourceBackendId } : {}),
  });
}
export interface BackupInfo {
  filename: string; size: number; createdAt: number;
}
export interface BackupPolicy {
  enabled: boolean;
  frequency: 'daily' | 'weekly';
  time: string;
  weekday: number;
  timezone: string;
  retainCount: number;
  retainDays: number;
  maxBytes: number;
  offsiteBackendId: string;
  offsitePrefix: string;
  verifyAfterCopy: boolean;
  lastRunAt?: number;
  lastSuccessAt?: number;
  nextRunAt?: number;
  lastError?: string;
  lastJobId?: string;
}
export function adminBackupPolicy() {
  return request<{ policy: BackupPolicy; retentionPreview: string[]; instanceId: string }>('/admin/backup-policy');
}
export function adminSaveBackupPolicy(policy: BackupPolicy) {
  return request<{ policy: BackupPolicy }>('/admin/backup-policy', { method: 'PUT', body: JSON.stringify(policy) });
}
export function adminOffsiteBackups() {
  return request<{ configured: boolean; backendId?: string; prefix?: string; backups: BackupInfo[] }>('/admin/backups/offsite');
}
export async function adminDownloadOffsiteBackup(filename: string): Promise<Blob> {
  const token = getToken();
  const res = await fetch(`/api/admin/backups/offsite/${encodeURIComponent(filename)}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId() },
  });
  if (!res.ok) throw await parseError(res);
  return res.blob();
}
export async function adminRestoreOffsiteBackup(filename: string) {
  const token = getToken();
  const res = await fetch(`/api/admin/backups/offsite/${encodeURIComponent(filename)}/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId(), 'X-Device-Platform': detectPlatform(), 'X-Device-Name': detectDeviceName() },
  });
  if (!res.ok) throw await parseError(res);
  return res.json() as Promise<{ ok: boolean; users: number; blobs: number; bytes: number; userDir: string; preRestore: string; syncBase: number }>;
}
export function adminBackups() { return request<{ backups: BackupInfo[]; busy: boolean; restoring: boolean }>('/admin/backups'); }
export function adminStartBackup() {
  return request<{ job: StorageJob }>('/admin/backups', { method: 'POST' });
}
export function adminDeleteBackup(filename: string) {
  return request<{ ok: boolean }>(`/admin/backups/${encodeURIComponent(filename)}`, { method: 'DELETE' });
}
export async function adminUploadBackup(file: File) {
  const token = getToken();
  const res = await fetch('/api/admin/backups/upload', {
    method: 'POST',
    body: file,
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId(), 'X-Device-Platform': detectPlatform(), 'X-Device-Name': detectDeviceName(), 'Content-Type': 'application/gzip' },
  });
  if (!res.ok) throw await parseError(res);
  return res.json() as Promise<{ filename: string; size: number }>;
}
export async function adminDownloadBackup(filename: string): Promise<Blob> {
  const token = getToken();
  const res = await fetch(`/api/admin/backups/${encodeURIComponent(filename)}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId() },
  });
  if (!res.ok) throw await parseError(res);
  return res.blob();
}
export async function adminRestoreBackup(filename: string) {
  const token = getToken();
  const res = await fetch(`/api/admin/backups/${encodeURIComponent(filename)}/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId(), 'X-Device-Platform': detectPlatform(), 'X-Device-Name': detectDeviceName() },
  });
  if (!res.ok) throw await parseError(res);
  return res.json() as Promise<{ ok: boolean; users: number; blobs: number; bytes: number; userDir: string; preRestore: string; syncBase: number }>;
}
export function adminAudit(limit = 100) {
  return request<{ entries: { id: number; at: number; username: string; action: string; detail: string }[] }>(`/admin/audit?limit=${limit}`);
}
export function adminDevices() {
  return request<{ devices: { userId: number; username: string; deviceId: string; name: string; platform: string; lastSeenAt: number }[] }>('/admin/devices');
}

export interface MyStorage {
  usersRoot: string;
  userDir: string;
  layout: string[];
  size: number;
  folders: Record<string, number>;
  usedBytes: number;
  quotaBytes: number;
  cacheBytes: number;
  cacheLimitBytes: number;
  backupBytes: number;
  tempBytes: number;
  uploadCount?: number;
  uploadReservedBytes?: number;
  uploadTempBytes?: number;
  backend: string;
  backendName: string;
  jobs: StorageJob[];
  busy: boolean;
}
export function myStorage() { return request<MyStorage>('/me/storage'); }
export function cleanupMyStorageCache() {
  return request<{ ok: boolean; clearedBytes: number }>('/me/storage/cleanup', { method: 'POST' });
}
export async function exportMyAccount(): Promise<Blob> {
  const token = getToken();
  const res = await fetch('/api/me/export', {
    headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': getDeviceId() },
  });
  if (!res.ok) throw await parseError(res);
  return res.blob();
}
export function adminClearStorageCache() {
  return request<{ ok: boolean; clearedBytes: number }>('/admin/storage/cache/cleanup', { method: 'POST' });
}
export interface StorageIntegrityIssue { id: string; userId: number; sha256?: string; kind?: string; error?: string; }
export interface StorageIntegrityReport {
  checked: number; ok: number; missing: number; mismatch: number;
  missingItems: StorageIntegrityIssue[]; mismatchItems: StorageIntegrityIssue[];
  orphanCache: number; orphanCacheBytes: number; orphanLocal: number; orphanLocalBytes: number;
  truncated: boolean; finishedAt: number;
}
export function adminStorageIntegrity() {
  return request<StorageIntegrityReport>('/admin/storage/integrity', { method: 'POST' });
}
export function adminSetUsersRoot(usersRoot: string) {
  return request<{ ok: boolean; usersRoot?: string; unchanged?: boolean; job?: StorageJob }>('/admin/storage', {
    method: 'PATCH', body: JSON.stringify({ usersRoot }),
  });
}
