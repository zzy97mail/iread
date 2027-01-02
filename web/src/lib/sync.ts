import { db } from './db';
import { ApiError, getToken, pingServer, pull, pullSnapshot, push, uploadBlob, listBlobs, downloadBlob, deleteUpload, headBlob, blobDownloadTicket, type SyncChange } from './api';
import { getDeviceId, nextHlc, seedHlc, sha256Hex } from './util';
import { RemoteRangeFile, type BookFileSource } from './remoteFile';
import type { Annotation, Book, Bookmark, Collection, FontEntry, Progress, ReadingSession, ReaderSettings } from '../types';
import { SETTINGS_META_KEY, getSettings } from './db';

const PULL_CURSOR_KEY = 'sync:cursor';
const LAST_SYNC_KEY = 'sync:lastAt';

export interface UploadingState {
  name: string;
  kind: 'book' | 'font';
  loaded: number;
  total: number;
  uploadId?: string;
}

export interface SyncState {
  running: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
  pulled: number;
  pushed: number;
  rejected: number;
  unauthorized?: boolean;
  uploading?: UploadingState | null;
}

let state: SyncState = { running: false, lastSyncedAt: null, lastError: null, pulled: 0, pushed: 0, rejected: 0, uploading: null };
const listeners = new Set<(s: SyncState) => void>();
export function subscribeSync(fn: (s: SyncState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}
function emit(patch: Partial<SyncState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn(state));
}
export function getSyncState(): SyncState { return state; }

async function cursor(): Promise<number> {
  const row = await db.meta.get(PULL_CURSOR_KEY);
  return row ? Number(row.value) || 0 : 0;
}

const CONFLICT_TTL = 30 * 24 * 60 * 60 * 1000;

/** Count local rows that still need to be uploaded. */
export async function pendingChangeCount(): Promise<number> {
  const [books, progress, annotations, bookmarks, sessions, collections, fonts] = await Promise.all([
    db.books.filter(row => !!row.dirty).count(),
    db.progress.filter(row => !!row.dirty).count(),
    db.annotations.filter(row => !!row.dirty).count(),
    db.bookmarks.filter(row => !!row.dirty).count(),
    db.sessions.filter(row => !!row.dirty).count(),
    db.collections.filter(row => !!row.dirty).count(),
    db.fonts.filter(row => !!row.dirty).count(),
  ]);
  let count = books + progress + annotations + bookmarks + sessions + collections + fonts;
  const setting = await db.meta.get('sync:setting:' + SETTINGS_META_KEY);
  if (setting) {
    try {
      const parsed = JSON.parse(setting.value) as { dirty?: boolean };
      if (parsed.dirty !== false) count++;
    } catch { /* malformed setting metadata is ignored */ }
  }
  return count;
}

/** Expire old conflict records; unresolved conflicts can still be resolved manually. */
export async function pruneConflictRecords(now = Date.now()): Promise<number> {
  const rows = await db.meta.filter(row => row.key.startsWith('conflict:')).toArray();
  let removed = 0;
  for (const row of rows) {
    try {
      const conflict = JSON.parse(row.value) as { at?: number };
      if (!Number.isFinite(conflict.at) || now - (conflict.at ?? 0) > CONFLICT_TTL) {
        await db.meta.delete(row.key);
        removed++;
      }
    } catch {
      await db.meta.delete(row.key);
      removed++;
    }
  }
  return removed;
}

/** Clear the pull cursor and let the server send a snapshot or replay the log. */
export async function fullResync() {
  await db.meta.put({ key: PULL_CURSOR_KEY, value: '0' });
  return syncNow({ why: 'full' });
}

// ---------- PUSH ----------
async function collectDirty(): Promise<SyncChange[]> {
  const out: SyncChange[] = [];
  const books = await db.books.filter((b) => !!b.dirty).toArray();
  for (const b of books) {
    if (!b.deleted && !b.blobId) continue; // never publish a book that cannot be downloaded
    out.push({
      kind: 'bookshelf', id: b.id, hlc: b.hlc || nextHlc(), deleted: !!b.deleted,
      data: {
        title: b.title, author: b.author, format: b.format, size: b.size, sha256: b.sha256,
        blobId: b.blobId, addedAt: b.addedAt, updatedAt: b.updatedAt, lastOpenedAt: b.lastOpenedAt,
        totalChars: b.totalChars, status: b.status, cover: b.cover ?? '', collectionId: b.collectionId ?? null,
        tags: b.tags ?? [], readerTheme: b.readerTheme ?? 'inherit',
        rereading: !!b.rereading, rereadStartedAt: b.rereadStartedAt, rereadCount: b.rereadCount ?? 0,
        rereadOrigin: b.rereadOrigin ?? null,
      },
    });
  }
  const collections = await db.collections.filter((c) => !!c.dirty).toArray();
  for (const c of collections) {
    out.push({
      kind: 'collection', id: c.id, hlc: c.hlc || nextHlc(), deleted: !!c.deleted,
      data: { name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt },
    });
  }
  const fonts = await db.fonts.filter((f) => !!f.dirty).toArray();
  for (const f of fonts) {
    if (!f.deleted && !f.blobId) continue; // font metadata only after the binary is uploaded
    out.push({
      kind: 'font', id: f.id, hlc: f.hlc || nextHlc(), deleted: !!f.deleted,
      data: { name: f.name, family: f.family, fileName: f.fileName, size: f.size, blobId: f.blobId, sha256: f.sha256, addedAt: f.addedAt },
    });
  }
  const progress = await db.progress.filter((p) => !!p.dirty).toArray();
  for (const p of progress) {
    out.push({
      kind: 'progress', id: p.bookId, hlc: p.hlc || nextHlc(), deleted: !!p.deleted,
      data: { cfi: p.cfi, fraction: p.percent ?? p.fraction, index: p.index, location: p.location, updatedAt: p.updatedAt, deviceId: getDeviceId() },
    });
  }
  const anns = await db.annotations.filter((a) => !!a.dirty).toArray();
  for (const a of anns) {
    out.push({
      kind: 'annotation', id: a.id, hlc: a.hlc || nextHlc(), deleted: !!a.deleted,
      data: { bookId: a.bookId, type: a.type, cfi: a.cfi, text: a.text, note: a.note, color: a.color, chapter: a.chapter, percent: a.percent, locator: a.locator, createdAt: a.createdAt, updatedAt: a.updatedAt },
    });
  }
  const bms = await db.bookmarks.filter((b) => !!b.dirty).toArray();
  for (const b of bms) {
    out.push({
      kind: 'bookmark', id: b.id, hlc: b.hlc || nextHlc(), deleted: !!b.deleted,
      data: { bookId: b.bookId, cfi: b.cfi, fraction: b.fraction, text: b.text, chapter: b.chapter, locator: b.locator, createdAt: b.createdAt, updatedAt: b.updatedAt },
    });
  }
  const sessions = await db.sessions.filter((s) => !!s.dirty).toArray();
  for (const s of sessions) {
    out.push({
      kind: 'session', id: s.id, hlc: s.hlc || nextHlc(), deleted: !!s.deleted,
      data: { bookId: s.bookId, startedAt: s.startedAt, endedAt: s.endedAt, activeSeconds: s.activeSeconds, chars: s.chars, dayKey: s.dayKey },
    });
  }
  const settingMeta = await db.meta.get('sync:setting:' + SETTINGS_META_KEY);
  if (settingMeta) {
    try {
      const parsed = JSON.parse(settingMeta.value) as { data: ReaderSettings; hlc: string; dirty?: boolean };
      if (parsed.dirty !== false) {
        out.push({ kind: 'setting', id: SETTINGS_META_KEY, hlc: parsed.hlc || nextHlc(), data: parsed.data });
      }
    } catch { /* ignore */ }
  }
  return out;
}

async function markClean(changes: SyncChange[]) {
  await db.transaction('rw', [db.books, db.progress, db.annotations, db.bookmarks, db.sessions, db.meta, db.collections, db.fonts], async () => {
    for (const c of changes) {
      // only clear dirty if HLC still matches what we sent (avoid clearing edits made meanwhile)
      if (c.kind === 'bookshelf') {
        const row = await db.books.get(c.id);
        if (row && row.hlc === c.hlc) await db.books.update(c.id, { dirty: false });
      } else if (c.kind === 'progress') {
        const row = await db.progress.get(c.id);
        if (row && row.hlc === c.hlc) await db.progress.update(c.id, { dirty: false });
      } else if (c.kind === 'annotation') {
        const row = await db.annotations.get(c.id);
        if (row && row.hlc === c.hlc) await db.annotations.update(c.id, { dirty: false });
      } else if (c.kind === 'bookmark') {
        const row = await db.bookmarks.get(c.id);
        if (row && row.hlc === c.hlc) await db.bookmarks.update(c.id, { dirty: false });
      } else if (c.kind === 'session') {
        const row = await db.sessions.get(c.id);
        if (row && row.hlc === c.hlc) await db.sessions.update(c.id, { dirty: false });
      } else if (c.kind === 'collection') {
        const row = await db.collections.get(c.id);
        if (row && row.hlc === c.hlc) await db.collections.update(c.id, { dirty: false });
      } else if (c.kind === 'font') {
        const row = await db.fonts.get(c.id);
        if (row && row.hlc === c.hlc) await db.fonts.update(c.id, { dirty: false });
      } else if (c.kind === 'setting') {
        const meta = await db.meta.get('sync:setting:' + SETTINGS_META_KEY);
        if (meta) {
          try {
            const parsed = JSON.parse(meta.value);
            if (parsed.hlc === c.hlc) { parsed.dirty = false; await db.meta.put({ key: 'sync:setting:' + SETTINGS_META_KEY, value: JSON.stringify(parsed) }); }
          } catch { /* ignore */ }
        }
      }
    }
  });
}

// ---------- PULL / APPLY ----------
async function applyRemote(changes: SyncChange[], dirty = false) {
  await db.transaction('rw', [db.books, db.progress, db.annotations, db.bookmarks, db.sessions, db.meta, db.collections, db.fonts], async () => {
    for (const c of changes) {
      seedHlc(c.hlc);
      const data = (c.data ?? {}) as Record<string, unknown>;
      if (c.kind === 'bookshelf') {
        const cur = await db.books.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        if (c.deleted) {
          if (cur) await db.books.update(c.id, { deleted: true, hlc: c.hlc, dirty, updatedAt: (c.updatedAt as number) || Date.now() });
          continue;
        }
        const next: Book = {
          ...(cur ?? {}),
          id: c.id,
          title: String(data.title ?? cur?.title ?? '未命名'),
          author: String(data.author ?? cur?.author ?? '未知作者'),
          format: (data.format as Book['format']) ?? cur?.format ?? 'epub',
          size: Number(data.size ?? cur?.size ?? 0),
          sha256: String(data.sha256 ?? cur?.sha256 ?? ''),
          blobId: (data.blobId as string | undefined) ?? cur?.blobId,
          addedAt: Number(data.addedAt ?? cur?.addedAt ?? Date.now()),
          updatedAt: Number(data.updatedAt ?? Date.now()),
          lastOpenedAt: (data.lastOpenedAt as number | undefined) ?? cur?.lastOpenedAt,
          totalChars: (data.totalChars as number | undefined) ?? cur?.totalChars,
          status: (data.status as Book['status']) ?? cur?.status,
          cover: typeof data.cover === 'string' && data.cover ? data.cover : cur?.cover,
          collectionId: (data.collectionId as string | null | undefined) ?? cur?.collectionId,
          tags: Array.isArray(data.tags) ? data.tags.map(String).filter(Boolean) : cur?.tags,
          readerTheme: (data.readerTheme as Book['readerTheme']) ?? cur?.readerTheme,
          rereading: typeof data.rereading === 'boolean' ? data.rereading : cur?.rereading,
          rereadStartedAt: (data.rereadStartedAt as number | undefined) ?? cur?.rereadStartedAt,
          rereadCount: (data.rereadCount as number | undefined) ?? cur?.rereadCount,
          rereadOrigin: data.rereadOrigin === null ? undefined : ((data.rereadOrigin as Book['rereadOrigin']) ?? cur?.rereadOrigin),
          source: cur?.source ?? 'server',
          hlc: c.hlc,
          dirty,
          deleted: false,
        };
        await db.books.put(next);
      } else if (c.kind === 'collection') {
        const cur = await db.collections.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        await db.collections.put({
          id: c.id,
          name: String(data.name ?? cur?.name ?? '未命名分组'),
          createdAt: Number(data.createdAt ?? cur?.createdAt ?? Date.now()),
          updatedAt: Number(data.updatedAt ?? c.updatedAt ?? Date.now()),
          deleted: !!c.deleted,
          hlc: c.hlc,
          dirty,
        } as Collection);
      } else if (c.kind === 'font') {
        const cur = await db.fonts.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        const existingBlob = c.deleted ? undefined : (cur?.data ?? await db.fonts.get(c.id).then(r => r?.data));
        await db.fonts.put({
          id: c.id,
          name: String(data.name ?? cur?.name ?? '字体'),
          family: String(data.family ?? cur?.family ?? ('iRead-' + c.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12))),
          fileName: String(data.fileName ?? cur?.fileName ?? ''),
          size: Number(data.size ?? cur?.size ?? 0),
          sha256: data.sha256 as string | undefined,
          blobId: (data.blobId as string | undefined) ?? cur?.blobId,
          addedAt: Number(data.addedAt ?? cur?.addedAt ?? Date.now()),
          data: existingBlob ?? cur?.data,
          deleted: !!c.deleted,
          hlc: c.hlc,
          dirty,
        } as FontEntry);
      } else if (c.kind === 'progress') {
        const cur = await db.progress.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        const frac = Number(data.fraction ?? 0);
        await db.progress.put({
          bookId: c.id,
          cfi: data.cfi as string | undefined,
          fraction: frac,
          percent: frac,
          index: data.index as number | undefined,
          location: data.location as number | undefined,
          updatedAt: Number(data.updatedAt ?? c.updatedAt ?? Date.now()),
          deviceId: data.deviceId as string | undefined,
          hlc: c.hlc,
          dirty,
          deleted: !!c.deleted,
        } as Progress);
        if (!c.deleted) await db.books.update(c.id, { lastOpenedAt: Number(data.updatedAt ?? Date.now()) });
      } else if (c.kind === 'annotation') {
        const cur = await db.annotations.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        await db.annotations.put({
          id: c.id,
          bookId: String(data.bookId ?? cur?.bookId ?? ''),
          type: (data.type as Annotation['type']) ?? 'highlight',
          cfi: String(data.cfi ?? ''),
          text: String(data.text ?? ''),
          note: data.note as string | undefined,
          color: String(data.color ?? 'gold'),
          chapter: data.chapter as string | undefined,
          percent: data.percent as number | undefined,
          locator: data.locator as Annotation['locator'],
          createdAt: Number(data.createdAt ?? Date.now()),
          updatedAt: Number(data.updatedAt ?? Date.now()),
          deleted: !!c.deleted,
          hlc: c.hlc,
          dirty,
        });
      } else if (c.kind === 'bookmark') {
        const cur = await db.bookmarks.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        await db.bookmarks.put({
          id: c.id,
          bookId: String(data.bookId ?? cur?.bookId ?? ''),
          cfi: String(data.cfi ?? ''),
          fraction: Number(data.fraction ?? 0),
          text: data.text as string | undefined,
          chapter: data.chapter as string | undefined,
          locator: data.locator as Bookmark['locator'],
          createdAt: Number(data.createdAt ?? Date.now()),
          updatedAt: Number(data.updatedAt ?? Date.now()),
          deleted: !!c.deleted,
          hlc: c.hlc,
          dirty,
        } as Bookmark);
      } else if (c.kind === 'session') {
        const cur = await db.sessions.get(c.id);
        if (cur && cur.hlc && cur.hlc >= c.hlc) continue;
        await db.sessions.put({
          id: c.id,
          bookId: String(data.bookId ?? ''),
          startedAt: Number(data.startedAt ?? Date.now()),
          endedAt: Number(data.endedAt ?? Date.now()),
          activeSeconds: Number(data.activeSeconds ?? 0),
          chars: Number(data.chars ?? 0),
          dayKey: String(data.dayKey ?? ''),
          updatedAt: Number(c.updatedAt ?? Date.now()),
          deleted: !!c.deleted,
          hlc: c.hlc,
          dirty,
        } as ReadingSession);
      } else if (c.kind === 'setting' && c.id === SETTINGS_META_KEY) {
        const meta = await db.meta.get(SETTINGS_META_KEY + ':hlc');
        if (meta && meta.value >= c.hlc) continue;
        const remote = data as unknown as ReaderSettings;
        const local = await getSettings();
        const merged = { ...local, ...remote };
        await db.meta.put({ key: SETTINGS_META_KEY, value: JSON.stringify(merged) });
        await db.meta.put({ key: SETTINGS_META_KEY + ':hlc', value: c.hlc });
        if (dirty) await db.meta.put({ key: 'sync:setting:' + SETTINGS_META_KEY, value: JSON.stringify({ data: merged, hlc: c.hlc, dirty: true }) });
        else await db.meta.delete('sync:setting:' + SETTINGS_META_KEY);
      }
    }
  });
}

/** merge-time reconciliation for rejected changes: server copy wins (LWW by HLC) */
type RejectedSyncChange = SyncChange & { reason?: string };

async function applyRejected(rejected: RejectedSyncChange[]) {
  const remote = rejected
    .filter((r) => r.reason === 'stale' && r.hlc)
    .map((r) => ({ kind: r.kind, id: r.id, hlc: r.hlc!, deleted: r.deleted, data: r.data, updatedAt: Date.now() }));
  if (remote.length) await applyRemote(remote);
}

export interface SyncConflict {
  kind: string; id: string; at: number; localHlc: string; serverHlc: string;
  local: { deleted?: boolean; data?: unknown };
  server: { deleted?: boolean; data?: unknown };
}
const conflictKey = (kind: string, id: string) => `conflict:${kind}:${id}`;

/** Keep the local version of a conflict: write it back with a newer HLC and mark it for upload. */
export async function resolveConflictKeepLocal(conflict: SyncConflict): Promise<void> {
  const hlc = nextHlc();
  await applyRemote([{ kind: conflict.kind, id: conflict.id, hlc, deleted: !!conflict.local.deleted,
    data: conflict.local.data, updatedAt: Date.now() }], true);
  await db.meta.delete(conflictKey(conflict.kind, conflict.id));
}
/** Server copy already won; just remove the pending conflict record. */
export async function dismissConflict(conflict: SyncConflict): Promise<void> {
  await db.meta.delete(conflictKey(conflict.kind, conflict.id));
}

let uploadAbort: AbortController | null = null;

/** Stop the current upload. The server session is deleted and the local book/font remains for retry. */
export function cancelUpload(): void {
  const uploadId = state.uploading?.uploadId;
  uploadAbort?.abort();
  if (uploadId) void deleteUpload(uploadId).catch(() => undefined);
}

async function syncFiles(signal: AbortSignal) {
  // Upload local books without blobId; download metadata of server-only books is handled in shelf UI.
  const books = await db.books.filter((b) => !b.deleted && !b.blobId).toArray();
  const failures: string[] = [];
  for (const b of books) {
    const f = await db.files.get(b.id);
    if (!f) continue; // no local file to upload
    const total = f.blob.size || b.size || 0;
    let uploadId = '';
    let lastAt = 0;
    let lastLoaded = -1;
    const report = (loaded: number) => {
      const now = Date.now();
      if (loaded < total && (loaded === lastLoaded || now - lastAt < 200)) return;
      lastAt = now;
      lastLoaded = loaded;
      emit({ uploading: { name: b.title, kind: 'book', loaded, total, uploadId: uploadId || undefined } });
    };
    try {
      emit({ uploading: { name: b.title, kind: 'book', loaded: 0, total } });
      const res = await uploadBlob(f.blob, f.name, 'book', {
        sha256: b.sha256, signal, onSession: id => { uploadId = id; report(0); }, onProgress: report,
      });
      await db.books.update(b.id, { blobId: res.blob.id, dirty: true, hlc: nextHlc() });
    } catch (e) {
      if (signal.aborted) throw new Error('上传已取消');
      if (e instanceof ApiError && e.status === 401) throw e;
      failures.push(`《${b.title}》${e instanceof ApiError ? e.message : '上传失败'}`);
    } finally {
      emit({ uploading: null });
    }
  }
  // Upload locally stored font binaries that are not on the server yet.
  const fonts = await db.fonts.filter((f) => !f.deleted && !f.blobId).toArray();
  for (const f of fonts) {
    if (!f.data) continue;
    const total = f.data.size || f.size || 0;
    let uploadId = '';
    let lastAt = 0;
    let lastLoaded = -1;
    const report = (loaded: number) => {
      const now = Date.now();
      if (loaded < total && (loaded === lastLoaded || now - lastAt < 200)) return;
      lastAt = now;
      lastLoaded = loaded;
      emit({ uploading: { name: f.name, kind: 'font', loaded, total, uploadId: uploadId || undefined } });
    };
    try {
      emit({ uploading: { name: f.name, kind: 'font', loaded: 0, total } });
      const res = await uploadBlob(f.data, f.fileName || f.name + '.ttf', 'font', {
        sha256: f.sha256, signal, onSession: id => { uploadId = id; report(0); }, onProgress: report,
      });
      await db.fonts.update(f.id, { blobId: res.blob.id, dirty: true, hlc: nextHlc() });
    } catch (e) {
      if (signal.aborted) throw new Error('上传已取消');
      if (e instanceof ApiError && e.status === 401) throw e;
      failures.push(`字体 ${f.name} ${e instanceof ApiError ? e.message : '上传失败'}`);
    } finally {
      emit({ uploading: null });
    }
  }
  return failures;
}

let syncing = false;
export async function syncNow(opts: { why?: string } = {}): Promise<SyncState> {
  if (!getToken()) return state;
  if (syncing) return state;
  syncing = true;
  uploadAbort = new AbortController();
  emit({ running: true, lastError: null, unauthorized: false, uploading: null });
  let pulled = 0, pushed = 0, rejectedCount = 0;
  try {
    if (!navigator.onLine) throw new ApiError(0, 'network', '当前离线，联网后再同步');
    // Fail fast while the server is restarting instead of waiting through every
    // sync endpoint's normal timeout.
    if (!await pingServer(3000)) throw new ApiError(0, 'network', '无法连接服务器，请检查网络或服务器地址');
    await pruneConflictRecords().catch(() => undefined);
    const failures = await syncFiles(uploadAbort.signal);
    // push in batches
    const dirty = await collectDirty();
    const batchSize = 400;
    for (let i = 0; i < dirty.length; i += batchSize) {
      const batch = dirty.slice(i, i + batchSize).map((c) => ({ ...c }));
      const res = await push(getDeviceId(), batch);
      pushed += res.applied;
      rejectedCount += res.rejected.length;
      const localByKey = new Map(batch.map(c => [c.kind + ':' + c.id, c]));
      for (const rejection of res.rejected) {
        if (rejection.reason !== 'stale' || !rejection.hlc) continue;
        const local = localByKey.get(rejection.kind + ':' + rejection.id);
        if (!local) continue;
        if (JSON.stringify({ deleted: !!local.deleted, data: local.data ?? null }) ===
            JSON.stringify({ deleted: !!rejection.deleted, data: rejection.data ?? null })) continue;
        const conflict: SyncConflict = {
          kind: rejection.kind, id: rejection.id, at: Date.now(),
          localHlc: local.hlc, serverHlc: rejection.hlc,
          local: { deleted: !!local.deleted, data: local.data },
          server: { deleted: !!rejection.deleted, data: rejection.data },
        };
        await db.meta.put({ key: conflictKey(conflict.kind, conflict.id), value: JSON.stringify(conflict) });
      }
      await applyRejected(res.rejected);
      const failed = new Set(res.rejected.filter(r => r.reason !== 'stale' || !r.hlc).map(r => r.kind + ':' + r.id));
      if (failed.size) failures.push(`${failed.size} 条变更未被服务器接受`);
      await markClean(batch.filter(c => !failed.has(c.kind + ':' + c.id)));
    }
    // pull loop
    let since = await cursor();
    let snapshotPasses = 0;
    for (;;) {
      const res = await pull(since, 500);
      if (res.snapshotRequired) {
        if (++snapshotPasses > 3) throw new Error('同步快照多次重试失败，请稍后再试');
        let afterKind = '';
        let afterId = '';
        for (;;) {
          const page = await pullSnapshot(afterKind, afterId, 500);
          if (page.changes.length) {
            await applyRemote(page.changes);
            pulled += page.changes.length;
          }
          if (!page.hasMore) break;
          if (!page.nextKind && !page.nextId) throw new Error('同步快照分页未前进，请重试');
          afterKind = page.nextKind;
          afterId = page.nextId;
        }
        // Items may have changed while the snapshot was read; the changes
        // after this boundary will be pulled on the next iteration.
        since = res.seq;
        await db.meta.put({ key: PULL_CURSOR_KEY, value: String(since) });
        continue;
      }
      if (res.hasMore && res.seq <= since) throw new Error('同步游标未前进，请重试');
      if (res.changes.length) {
        await applyRemote(res.changes);
        pulled += res.changes.length;
      }
      since = res.seq;
      await db.meta.put({ key: PULL_CURSOR_KEY, value: String(since) });
      if (!res.hasMore) break;
    }
    if (failures.length) throw new Error(`${failures[0]}，未同步内容已保留，稍后重试`);
    const now = Date.now();
    await db.meta.put({ key: LAST_SYNC_KEY, value: String(now) });
    emit({ lastSyncedAt: now, pulled, pushed, rejected: rejectedCount });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    emit({ lastError: msg, unauthorized: e instanceof ApiError && e.status === 401 });
  } finally {
    syncing = false;
    uploadAbort = null;
    emit({ running: false, uploading: null });
  }
  return state;
}

/** Download a server-side book file into local storage */
function sourceMime(format: string): string {
  if (format === 'pdf') return 'application/pdf';
  if (format === 'epub') return 'application/epub+zip';
  return 'application/octet-stream';
}

/** Open a book without forcing a full download for remote PDF/EPUB. Other
 * formats, small unsupported servers and explicit downloads keep the Blob path. */
export async function fetchBookSource(book: Book, signal?: AbortSignal): Promise<BookFileSource | null> {
  const local = await db.files.get(book.id);
  if (local) return local.blob;
  if (!navigator.onLine) throw new Error('这本书尚未下载，请联网后再试');
  const id = book.blobId ?? (await listBlobs()).blobs.find(b => b.sha256 === book.sha256)?.id;
  if (!id) return null;
  if (book.format === 'pdf' || book.format === 'epub') {
    let ticket = null;
    try {
      ticket = await blobDownloadTicket(id, signal);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error;
      // Older servers do not have the ticket endpoint; fall through to the
      // v0.24 HEAD negotiation below.
    }
    if (ticket) {
      if (ticket.range && ticket.size > 0) {
        if (!book.blobId) await db.books.update(book.id, { blobId: id });
        const direct = ticket.transfer === 'direct' && ticket.url
          ? { url: ticket.url, expiresAt: ticket.expiresAt, refresh: () => blobDownloadTicket(id, signal) }
          : undefined;
        return new RemoteRangeFile(id, ticket.size, `${book.title}.${book.format}`, sourceMime(book.format), { etag: ticket.etag, signal, direct });
      }
    } else {
      try {
        const info = await headBlob(id, signal);
        if (info.acceptRanges && info.directRange && info.size > 0) {
          if (!book.blobId) await db.books.update(book.id, { blobId: id });
          return new RemoteRangeFile(id, info.size, `${book.title}.${book.format}`, sourceMime(book.format), { etag: info.etag, signal });
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error;
        // Older servers or a temporarily unavailable HEAD fall back to the
        // existing full-download path, which verifies SHA before opening.
      }
    }
  }
  return fetchBookFile(book, signal);
}

export async function fetchBookFile(book: Book, signal?: AbortSignal): Promise<Blob | null> {
  const local = await db.files.get(book.id);
  if (local) return local.blob;
  if (!navigator.onLine) throw new Error('这本书尚未下载，请联网后再试');
  const id = book.blobId ?? (await listBlobs()).blobs.find(b => b.sha256 === book.sha256)?.id;
  if (!id) return null;
  const blob = await downloadBlob(id, signal);
  if (book.sha256 && await sha256Hex(await blob.arrayBuffer()) !== book.sha256) {
    throw new Error('文件校验不一致，未保存下载内容');
  }
  if (signal?.aborted) throw new DOMException('下载已取消', 'AbortError');
  await db.files.put({ id: book.id, blob, name: book.title + '.' + book.format, addedAt: Date.now() });
  if (!book.blobId) await db.books.update(book.id, { blobId: id });
  return blob;
}

// Background helpers for auto-sync scheduling
let timer: ReturnType<typeof setInterval> | undefined;
export function startAutoSync(intervalMs = 30000) {
  if (timer) return;
  timer = setInterval(() => { if (getToken() && navigator.onLine) void syncNow({ why: 'timer' }); }, intervalMs);
}
export function stopAutoSync() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
