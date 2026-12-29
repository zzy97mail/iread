import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { db, getSettings, SETTINGS_META_KEY } from './db';
import { nextHlc, randomId } from './util';
import type { Annotation, Book, Bookmark, Collection, FontEntry, Progress, ReadingSession, ReaderSettings } from '../types';

interface BackupManifest {
  format?: string;
  version?: number;
  exportedAt?: string;
  settings?: ReaderSettings;
  books?: Book[];
  progress?: Progress[];
  annotations?: Annotation[];
  bookmarks?: Bookmark[];
  sessions?: ReadingSession[];
  collections?: Collection[];
  fonts?: FontEntry[];
}

/** Build a self-contained .iread zip with JSON metadata and the original book/font files. */
export async function exportBackup(): Promise<Blob> {
  const [settings, books, files, progress, annotations, bookmarks, sessions, collections, fonts] = await Promise.all([
    getSettings(),
    db.books.filter(b => !b.deleted).toArray(),
    db.files.toArray(),
    db.progress.filter(p => !p.deleted).toArray(),
    db.annotations.filter(a => !a.deleted).toArray(),
    db.bookmarks.filter(b => !b.deleted).toArray(),
    db.sessions.filter(s => !s.deleted).toArray(),
    db.collections.filter(c => !c.deleted).toArray(),
    db.fonts.filter(f => !f.deleted).toArray(),
  ]);
  const bookIds = new Set(books.map(b => b.id));
  const manifest: BackupManifest = {
    format: 'iread-backup', version: 1, exportedAt: new Date().toISOString(),
    settings, books, progress, annotations, bookmarks, sessions, collections,
    fonts: fonts.map(({ data, ...rest }) => rest),
  };
  const entries: Record<string, Uint8Array> = { 'data.json': strToU8(JSON.stringify(manifest, null, 2)) };
  for (const file of files) {
    if (bookIds.has(file.id)) entries[`books/${file.id}`] = new Uint8Array(await file.blob.arrayBuffer());
  }
  for (const font of fonts) {
    if (font.data) entries[`fonts/${font.id}`] = new Uint8Array(await font.data.arrayBuffer());
  }
  return new Blob([zipSync(entries, { level: 6 })], { type: 'application/zip' });
}

/**
 * Merge a .iread backup into the current account/guest database. Books are
 * deduplicated by sha256, existing notes win on id conflict, and restored
 * records are marked dirty so they sync (and re-upload files) on the next run.
 */
export async function importBackup(file: File): Promise<{ books: number; annotations: number; bookmarks: number; sessions: number }> {
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const dataEntry = entries['data.json'];
  if (!dataEntry) throw new Error('不是有效的 iRead 备份文件');
  let data: BackupManifest;
  try { data = JSON.parse(strFromU8(dataEntry)) as BackupManifest; }
  catch { throw new Error('备份文件内容损坏'); }
  if (data.format !== 'iread-backup' || data.version !== 1) throw new Error('不支持的备份版本');
  const summary = { books: 0, annotations: 0, bookmarks: 0, sessions: 0 };
  const backupCollections = data.collections ?? [];
  const backupBooks = data.books ?? [];
  const backupProgress = data.progress ?? [];
  const backupAnnotations = data.annotations ?? [];
  const backupBookmarks = data.bookmarks ?? [];
  const backupSessions = data.sessions ?? [];
  const backupFonts = data.fonts ?? [];
  const blobOf = (path: string) => entries[path] ? new Blob([entries[path]]) : undefined;

  await db.transaction('rw', [db.books, db.files, db.progress, db.annotations, db.bookmarks, db.sessions, db.meta, db.fonts, db.collections], async () => {
    const collections = await db.collections.toArray();
    const collectionMap = new Map<string, string>();
    for (const c of backupCollections) {
      if (c.deleted) continue;
      const existing = collections.find(x => !x.deleted && x.name === c.name);
      if (existing) { collectionMap.set(c.id, existing.id); continue; }
      let id = c.id;
      if (await db.collections.get(id)) id = randomId('c');
      const next = { ...c, id, deleted: false, dirty: true, hlc: nextHlc(), updatedAt: c.updatedAt || Date.now() };
      await db.collections.put(next);
      collections.push(next);
      collectionMap.set(c.id, id);
    }

    const books = await db.books.toArray();
    const bookMap = new Map<string, string>();
    for (const b of backupBooks) {
      if (b.deleted) continue;
      const same = books.find(x => !x.deleted && x.sha256 === b.sha256);
      let targetId: string;
      if (same) targetId = same.id;
      else {
        targetId = b.id;
        if (await db.books.get(targetId)) targetId = randomId('b');
        const next: Book = {
          ...b, id: targetId, collectionId: b.collectionId ? collectionMap.get(b.collectionId) : undefined,
          blobId: undefined, dirty: true, hlc: nextHlc(), updatedAt: b.updatedAt || Date.now(),
        };
        await db.books.put(next);
        books.push(next);
        summary.books++;
      }
      bookMap.set(b.id, targetId);
      const restored = blobOf(`books/${b.id}`);
      if (restored && !(await db.files.get(targetId))) {
        await db.files.put({ id: targetId, blob: restored, name: b.title + '.' + b.format, addedAt: Date.now() });
      }
    }

    for (const p of backupProgress) {
      const targetId = bookMap.get(p.bookId);
      if (!targetId || p.deleted) continue;
      const existing = await db.progress.get(targetId);
      if (!existing || (p.updatedAt || 0) > (existing.updatedAt || 0)) {
        await db.progress.put({ ...p, bookId: targetId, deleted: false, dirty: true, hlc: nextHlc() });
      }
    }
    for (const a of backupAnnotations) {
      const targetId = bookMap.get(a.bookId);
      if (!targetId || a.deleted || await db.annotations.get(a.id)) continue;
      await db.annotations.put({ ...a, bookId: targetId, deleted: false, dirty: true, hlc: nextHlc() });
      summary.annotations++;
    }
    for (const b of backupBookmarks) {
      const targetId = bookMap.get(b.bookId);
      if (!targetId || b.deleted || await db.bookmarks.get(b.id)) continue;
      await db.bookmarks.put({ ...b, bookId: targetId, deleted: false, dirty: true, hlc: nextHlc() });
      summary.bookmarks++;
    }
    for (const s of backupSessions) {
      const targetId = bookMap.get(s.bookId);
      if (!targetId || s.deleted || await db.sessions.get(s.id)) continue;
      await db.sessions.put({ ...s, bookId: targetId, deleted: false, dirty: true, hlc: nextHlc() });
      summary.sessions++;
    }
    for (const f of backupFonts) {
      if (f.deleted || await db.fonts.get(f.id)) continue;
      let id = f.id;
      if (await db.fonts.get(id)) id = randomId('f');
      const restored = blobOf(`fonts/${f.id}`);
      await db.fonts.put({ ...f, id, blobId: undefined, data: restored ?? undefined, deleted: false, dirty: true, hlc: nextHlc() });
    }
    if (data.settings) {
      const hlc = nextHlc();
      await db.meta.bulkPut([
        { key: SETTINGS_META_KEY, value: JSON.stringify(data.settings) },
        { key: SETTINGS_META_KEY + ':hlc', value: hlc },
        { key: 'sync:setting:' + SETTINGS_META_KEY, value: JSON.stringify({ data: data.settings, hlc, dirty: true }) },
      ]);
    }
  });
  return summary;
}
