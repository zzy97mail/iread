import Dexie, { type Table } from 'dexie';
import type { Annotation, Book, BookChapterIndex, Bookmark, ChapterPageMap, Collection, FontEntry, Progress, ProgressSnapshot, ReaderSettings, ReadingSession, SyncMeta } from '../types';
import type { BookFormat, BookStatus } from '../types';
import { countChineseChars, decodeText, nextHlc, randomId, sha256Hex, SUPPORTED_FORMATS } from './util';
import { extractBookMetadata } from './metadata';

const BOOK_METADATA_REVISION = 2;

export interface FileRow {
  id: string; // bookId
  blob: Blob;
  name: string;
  addedAt: number;
}

export class IReadDB extends Dexie {
  books!: Table<Book, string>;
  files!: Table<FileRow, string>;
  progress!: Table<Progress, string>;
  annotations!: Table<Annotation, string>;
  bookmarks!: Table<Bookmark, string>;
  sessions!: Table<ReadingSession, string>;
  meta!: Table<SyncMeta, string>;
  fonts!: Table<FontEntry, string>;
  collections!: Table<Collection, string>;
  bookChapters!: Table<BookChapterIndex, string>;
  bookChapterPages!: Table<ChapterPageMap, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      books: 'id, title, author, sha256, addedAt, updatedAt, lastOpenedAt, status, deleted, dirty',
      files: 'id',
      progress: 'bookId, updatedAt, dirty',
      annotations: 'id, bookId, createdAt, updatedAt, deleted, dirty',
      bookmarks: 'id, bookId, createdAt, updatedAt, deleted, dirty',
      sessions: 'id, bookId, startedAt, dayKey, dirty',
      meta: 'key',
    });
    this.version(2).stores({
      fonts: 'id, name, addedAt, deleted, dirty',
      collections: 'id, name, updatedAt, deleted, dirty',
    });
    this.version(3).stores({
      bookChapters: 'bookId, sha256, updatedAt',
      bookChapterPages: 'key, bookId, sha256, layoutSignature, updatedAt',
    });
  }
}

// Do not auto-claim the legacy, unscoped database: its owner is not known.
export let db: IReadDB;
export function selectAccountDatabase(accountId: number): void {
  const name = `iread-account-${accountId}`;
  if (db?.name === name) return;
  db?.close();
  db = new IReadDB(name);
}

export const GUEST_DB_NAME = 'iread-guest';
export function selectGuestDatabase(): void {
  if (db?.name === GUEST_DB_NAME) return;
  db?.close();
  db = new IReadDB(GUEST_DB_NAME);
}

/**
 * Move the anonymous local library into an account database. Existing account
 * records win on conflict, books are deduplicated by sha256, and the guest
 * database is cleared only after a successful merge. Safe to retry.
 */
export async function mergeGuestIntoAccount(accountId: number): Promise<{ books: number; annotations: number; bookmarks: number; sessions: number }> {
  const guest = new IReadDB(GUEST_DB_NAME);
  const target = new IReadDB(`iread-account-${accountId}`);
  const summary = { books: 0, annotations: 0, bookmarks: 0, sessions: 0 };
  try {
    await guest.open();
    await target.open();
    const [guestCollections, guestBooks, guestProgress, guestAnnotations, guestBookmarks, guestSessions, guestFonts, guestSettings] = await Promise.all([
      guest.collections.toArray(), guest.books.toArray(), guest.progress.toArray(), guest.annotations.toArray(),
      guest.bookmarks.toArray(), guest.sessions.toArray(), guest.fonts.toArray(), guest.meta.get(SETTINGS_META_KEY),
    ]);

    const accountCollections = await target.collections.toArray();
    const collectionMap = new Map<string, string>();
    const copiedCollections: Collection[] = [];
    for (const c of guestCollections) {
      if (c.deleted) continue;
      const existing = accountCollections.find(x => !x.deleted && x.name === c.name);
      if (existing) { collectionMap.set(c.id, existing.id); continue; }
      let id = c.id;
      if (await target.collections.get(id)) id = randomId('c');
      const next = { ...c, id, dirty: true, hlc: nextHlc(), updatedAt: Date.now() };
      await target.collections.put(next);
      accountCollections.push(next);
      copiedCollections.push(next);
      collectionMap.set(c.id, id);
    }
    for (const collection of copiedCollections) {
      if (!collection.parentId) continue;
      const parentId = collectionMap.get(collection.parentId);
      if (parentId !== collection.parentId) {
        await target.collections.update(collection.id, { parentId });
        collection.parentId = parentId;
      }
    }

    const accountBooks = await target.books.toArray();
    const bookMap = new Map<string, string>();
    for (const b of guestBooks) {
      const same = !b.deleted ? accountBooks.find(x => !x.deleted && x.sha256 === b.sha256) : undefined;
      let targetId: string;
      if (same) targetId = same.id;
      else {
        targetId = b.id;
        if (await target.books.get(targetId)) targetId = randomId('b');
        const next = {
          ...b, id: targetId, collectionId: b.collectionId ? collectionMap.get(b.collectionId) : undefined,
          dirty: true, hlc: nextHlc(), updatedAt: b.updatedAt || Date.now(),
        };
        await target.books.put(next);
        accountBooks.push(next);
        summary.books++;
      }
      bookMap.set(b.id, targetId);
      if (!b.deleted) {
        const file = await guest.files.get(b.id);
        if (file && !(await target.files.get(targetId))) await target.files.put({ ...file, id: targetId });
      }
    }

    for (const p of guestProgress) {
      const targetId = bookMap.get(p.bookId);
      if (!targetId || p.deleted) continue;
      const existing = await target.progress.get(targetId);
      if (!existing || (p.updatedAt || 0) > (existing.updatedAt || 0)) {
        await target.progress.put({ ...p, bookId: targetId, dirty: true, hlc: nextHlc() });
      }
    }
    for (const a of guestAnnotations) {
      const targetId = bookMap.get(a.bookId);
      if (!targetId || a.deleted || await target.annotations.get(a.id)) continue;
      await target.annotations.put({ ...a, bookId: targetId, dirty: true, hlc: nextHlc() });
      summary.annotations++;
    }
    for (const b of guestBookmarks) {
      const targetId = bookMap.get(b.bookId);
      if (!targetId || b.deleted || await target.bookmarks.get(b.id)) continue;
      await target.bookmarks.put({ ...b, bookId: targetId, dirty: true, hlc: nextHlc() });
      summary.bookmarks++;
    }
    for (const s of guestSessions) {
      const targetId = bookMap.get(s.bookId);
      if (!targetId || s.deleted || await target.sessions.get(s.id)) continue;
      await target.sessions.put({ ...s, bookId: targetId, dirty: true, hlc: nextHlc() });
      summary.sessions++;
    }
    for (const f of guestFonts) {
      if (f.deleted || await target.fonts.get(f.id)) continue;
      await target.fonts.put({ ...f, dirty: true, hlc: nextHlc() });
    }

    if (guestSettings && !(await target.meta.get(SETTINGS_META_KEY))) {
      try {
        const data = JSON.parse(guestSettings.value) as ReaderSettings;
        const hlc = nextHlc();
        await target.meta.bulkPut([
          { key: SETTINGS_META_KEY, value: guestSettings.value },
          { key: SETTINGS_META_KEY + ':hlc', value: hlc },
          { key: 'sync:setting:' + SETTINGS_META_KEY, value: JSON.stringify({ data, hlc, dirty: true }) },
        ]);
      } catch { /* Ignore a malformed guest settings row. */ }
    }

    await guest.transaction('rw', [guest.books, guest.files, guest.progress, guest.annotations, guest.bookmarks, guest.sessions, guest.meta, guest.fonts, guest.collections], async () => {
      await guest.books.clear();
      await guest.files.clear();
      await guest.progress.clear();
      await guest.annotations.clear();
      await guest.bookmarks.clear();
      await guest.sessions.clear();
      await guest.meta.clear();
      await guest.fonts.clear();
      await guest.collections.clear();
    });
  } finally {
    guest.close();
    target.close();
  }
  return summary;
}

export const DEFAULT_SETTINGS: ReaderSettings = {
  theme: 'paper',
  fontSize: 19,
  lineHeight: 1.7,
  paragraphSpacing: 0.8,
  footnoteAction: 'jump',
  bookInfoSource: 'metadata',
  readingGoals: { dailyMinutes: 0, weeklyDays: 0, yearlyBooks: 0 },
  fontFamily: 'serif',
  justify: true,
  hyphenate: false,
  indent: false,
  fontBold: false,
  fontWeight: 400,
  flow: 'paginated',
  gap: 6,
  margin: 28,
  marginTop: 20,
  marginBottom: 32,
  maxColumnCount: 1,
  eink: false,
  einkRefreshEvery: 6,
  idleTimeout: 120,
  pageTurnAnimation: false,
  tapToTurn: true,
  immersive: false,
  fullscreenMode: 'auto',
  brightness: 100,
  ttsRate: 1,
  uiFont: 'default',
  pageHeader: { show: true, left: 'chapter', center: 'none', right: 'battery' },
  pageFooter: { show: true, left: 'time', center: 'none', right: 'none' },
};

export const SETTINGS_META_KEY = 'reader-settings';

export interface LocalSettingsCache {
  settings: ReaderSettings;
  savedAt: number;
  pending?: boolean;
}

function normalizeSettings(parsed: Partial<ReaderSettings>): ReaderSettings {
  return {
    ...DEFAULT_SETTINGS, ...parsed,
    readingGoals: { ...DEFAULT_SETTINGS.readingGoals, ...(parsed.readingGoals ?? {}) },
    pageHeader: { ...DEFAULT_SETTINGS.pageHeader, ...(parsed.pageHeader ?? {}) },
    pageFooter: { ...DEFAULT_SETTINGS.pageFooter, ...(parsed.pageFooter ?? {}) },
  };
}

function localSettingsKey(): string {
  return `iread.readerSettings.${db?.name ?? 'none'}`;
}

/** Mirror reader preferences in localStorage for immediate, reload-safe persistence. */
export function cacheLocalSettings(settings: ReaderSettings, pending = false): void {
  try {
    localStorage.setItem(localSettingsKey(), JSON.stringify({ settings, savedAt: Date.now(), pending }));
  } catch { /* localStorage may be unavailable or full */ }
}

export function readLocalSettings(): LocalSettingsCache | null {
  try {
    const raw = localStorage.getItem(localSettingsKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalSettingsCache;
    if (!parsed?.settings || typeof parsed.settings !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function getSettings(): Promise<ReaderSettings> {
  const cached = readLocalSettings();
  // A pending mirror contains the user's latest input even if IndexedDB or
  // the network has not finished persisting/syncing it yet.
  if (cached?.pending) return normalizeSettings(cached.settings);
  const row = await db.meta.get(SETTINGS_META_KEY);
  if (!row) return cached ? normalizeSettings(cached.settings) : { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(row.value) as Partial<ReaderSettings>;
    const merged = normalizeSettings(parsed);
    cacheLocalSettings(merged);
    return merged;
  } catch {
    return cached ? normalizeSettings(cached.settings) : { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(patch: Partial<ReaderSettings>): Promise<ReaderSettings> {
  return db.transaction('rw', db.meta, async () => {
    const next = { ...await getSettings(), ...patch };
    const hlc = nextHlc();
    await db.meta.bulkPut([
      { key: SETTINGS_META_KEY, value: JSON.stringify(next) },
      { key: SETTINGS_META_KEY + ':hlc', value: hlc },
      { key: 'sync:setting:' + SETTINGS_META_KEY, value: JSON.stringify({ data: next, hlc, dirty: true }) },
    ]);
    return next;
  });
}

export async function importBook(
  file: File,
  opts: { title?: string; author?: string; cover?: string } = {},
): Promise<Book> {
  const ext = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
  if (!SUPPORTED_FORMATS.includes(ext) || !file.size) throw new Error('格式不支持或文件为空');
  if (!crypto.subtle) throw new Error('请通过 HTTPS 或本机地址导入');
  const buf = await file.arrayBuffer();
  const sha256 = await sha256Hex(buf);
  const existing = await db.books.where('sha256').equals(sha256).filter(b => !b.deleted).first();
  if (existing) {
    await db.files.put({ id: existing.id, blob: file, name: file.name, addedAt: Date.now() });
    return existing;
  }
  const now = Date.now();
  const id = randomId('b');
  // Prefer the embedded metadata title/author/cover at import time. Keep the
  // filename as a fallback for formats such as TXT/PDF that carry no metadata.
  let extracted: { title?: string; author?: string; cover?: string } = {};
  try { extracted = await extractBookMetadata(file); } catch { extracted = {}; }
  const fileName = file.name.replace(/\.[^.]+$/, '');
  const metadataTitle = opts.title || extracted.title || fileName;
  const metadataAuthor = opts.author || extracted.author || '未知作者';
  const title = metadataTitle;
  const cover = opts.cover === undefined ? extracted.cover : opts.cover;
  let totalChars: number | undefined;
  if (ext === 'txt') {
    try { totalChars = countChineseChars(decodeText(buf)) || undefined; } catch { totalChars = undefined; }
  }
  const book: Book = {
    id,
    title,
    author: metadataAuthor,
    fileName,
    metadataTitle,
    metadataAuthor,
    metadataRevision: BOOK_METADATA_REVISION,
    format: ext as BookFormat,
    size: file.size,
    sha256,
    cover,
    totalChars,
    addedAt: now,
    updatedAt: now,
    status: 'want',
    source: 'local',
    dirty: true,
    hlc: nextHlc(),
  };
  await db.transaction('rw', db.files, db.books, async () => {
    await db.files.put({ id, blob: file, name: file.name, addedAt: now });
    await db.books.put(book);
  });
  return book;
}

/** Fill metadata/file-name fields for books imported before the display-source setting existed. */
export async function backfillBookInfo(): Promise<boolean> {
  const infoFormats = ['epub', 'fb2', 'fbz', 'cbz', 'mobi', 'azw3'];
  const books = await db.books.filter(b => !b.deleted).toArray();
  let changed = false;
  for (const book of books) {
    const file = await db.files.get(book.id);
    const fileName = book.fileName || (file ? file.name.replace(/\.[^.]+$/, '') : book.title);
    let metadataTitle = book.metadataTitle;
    let metadataAuthor = book.metadataAuthor;
    let cover = book.cover;
    let metadataRevision = book.metadataRevision;
    if (file && infoFormats.includes(book.format) && metadataRevision !== BOOK_METADATA_REVISION) {
      try {
        const meta = await extractBookMetadata(new File([file.blob], file.name));
        if (!metadataTitle || metadataTitle === fileName) metadataTitle = meta.title || metadataTitle || book.title;
        if (!metadataAuthor || metadataAuthor === '未知作者') metadataAuthor = meta.author || metadataAuthor;
        if (!cover && meta.cover) cover = meta.cover;
        metadataRevision = BOOK_METADATA_REVISION;
      } catch { /* keep an older revision so a transient failure can retry later */ }
    }
    if (metadataTitle === undefined) metadataTitle = book.title;
    if (metadataAuthor === undefined) metadataAuthor = book.author;
    if (metadataRevision === undefined) metadataRevision = BOOK_METADATA_REVISION;
    const patch: Partial<Book> = {};
    if (fileName !== book.fileName) patch.fileName = fileName;
    if (metadataTitle !== book.metadataTitle) patch.metadataTitle = metadataTitle;
    if (metadataAuthor !== book.metadataAuthor) patch.metadataAuthor = metadataAuthor;
    if (metadataRevision !== book.metadataRevision) patch.metadataRevision = metadataRevision;
    if (cover !== book.cover) patch.cover = cover;
    if (book.title === fileName && metadataTitle !== book.title) patch.title = metadataTitle;
    if (book.status === 'finished' && book.finishedAt === undefined) {
      patch.finishedAt = book.lastOpenedAt ?? book.updatedAt;
      patch.finishedAtInferred = true;
    }
    if (Object.keys(patch).length) {
      await db.books.update(book.id, { ...patch, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
      changed = true;
    }
  }
  return changed;
}

/** Remove only the downloaded file on this device; book metadata and cloud copy remain. */
export async function removeLocalBookFile(id: string) {
  await db.files.delete(id);
}

export async function deleteBook(id: string) {
  const book = await db.books.get(id);
  if (!book) return;
  await db.books.update(id, { deleted: true, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
  await db.files.delete(id);
  await db.bookChapters.delete(id);
  await db.bookChapterPages.where('bookId').equals(id).delete();
}

/** Permanently remove a book and its local notes, bookmarks, history and file. Tombstones keep other devices in sync. */
export async function deleteBookRecords(id: string) {
  await db.transaction('rw', [db.progress, db.annotations, db.bookmarks, db.sessions], async () => {
    const now = Date.now();
    const progress = await db.progress.get(id);
    if (progress) await db.progress.put({ ...progress, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    for (const a of await db.annotations.where('bookId').equals(id).toArray()) {
      await db.annotations.put({ ...a, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    }
    for (const b of await db.bookmarks.where('bookId').equals(id).toArray()) {
      await db.bookmarks.put({ ...b, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    }
    for (const s of await db.sessions.where('bookId').equals(id).toArray()) {
      await db.sessions.put({ ...s, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    }
  });
}

export async function mergeBookRecords(sourceIds: string[], targetId: string) {
  const sources = [...new Set(sourceIds)].filter(id => id !== targetId);
  if (!sources.length) return;
  await db.transaction('rw', [db.sessions, db.annotations, db.bookmarks, db.progress], async () => {
    const now = Date.now();
    let bestProgress = await db.progress.get(targetId);
    if (bestProgress?.deleted) bestProgress = undefined;
    for (const sourceId of sources) {
      const progress = await db.progress.get(sourceId);
      if (progress && !progress.deleted && (!bestProgress || progress.updatedAt > bestProgress.updatedAt)) bestProgress = progress;
      if (progress) await db.progress.put({ ...progress, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    }
    if (bestProgress) await db.progress.put({ ...bestProgress, bookId: targetId, deleted: false, dirty: true, hlc: nextHlc(), updatedAt: now });
    for (const sourceId of sources) {
      for (const session of await db.sessions.where('bookId').equals(sourceId).toArray()) {
        if (session.deleted) continue;
        await db.sessions.put({ ...session, bookId: targetId, updatedAt: now, dirty: true, hlc: nextHlc() });
      }
      for (const annotation of await db.annotations.where('bookId').equals(sourceId).toArray()) {
        if (annotation.deleted) continue;
        await db.annotations.put({ ...annotation, bookId: targetId, updatedAt: now, dirty: true, hlc: nextHlc() });
      }
      for (const bookmark of await db.bookmarks.where('bookId').equals(sourceId).toArray()) {
        if (bookmark.deleted) continue;
        await db.bookmarks.put({ ...bookmark, bookId: targetId, updatedAt: now, dirty: true, hlc: nextHlc() });
      }
    }
  });
}

export async function purgeBook(id: string, keepRecords = false) {
  await db.transaction('rw', [db.books, db.files, db.progress, db.annotations, db.bookmarks, db.sessions, db.bookChapters, db.bookChapterPages], async () => {
    const now = Date.now();
    if (await db.books.get(id)) await db.books.update(id, { deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
    if (!keepRecords) {
      const progress = await db.progress.get(id);
      if (progress) await db.progress.put({ ...progress, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
      for (const a of await db.annotations.where('bookId').equals(id).toArray()) {
        await db.annotations.put({ ...a, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
      }
      for (const b of await db.bookmarks.where('bookId').equals(id).toArray()) {
        await db.bookmarks.put({ ...b, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
      }
      for (const s of await db.sessions.where('bookId').equals(id).toArray()) {
        await db.sessions.put({ ...s, deleted: true, dirty: true, hlc: nextHlc(), updatedAt: now });
      }
    }
    await db.files.delete(id);
    await db.bookChapters.delete(id);
    await db.bookChapterPages.where('bookId').equals(id).delete();
  });
}

export async function restoreBook(id: string) {
  await db.books.update(id, { deleted: false, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function setBookStatus(id: string, status: BookStatus) {
  const book = await db.books.get(id);
  const patch: Partial<Book> = { status, updatedAt: Date.now(), dirty: true, hlc: nextHlc() };
  if (status === 'finished') {
    if (book?.status !== 'finished' || book.finishedAt === undefined) {
      patch.finishedAt = Date.now();
      patch.finishedAtInferred = false;
    }
  } else if (book?.status === 'finished') {
    patch.finishedAt = undefined;
    patch.finishedAtInferred = undefined;
  }
  await db.books.update(id, patch);
}

export async function updateBookMeta(id: string, patch: Partial<Book>) {
  await db.books.update(id, { ...patch, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function getChapterIndex(bookId: string): Promise<BookChapterIndex | undefined> {
  return db.bookChapters.get(bookId);
}

export async function saveChapterIndex(index: BookChapterIndex): Promise<void> {
  await db.bookChapters.put({ ...index, updatedAt: Date.now() });
}

export async function getChapterPageMap(key: string): Promise<ChapterPageMap | undefined> {
  return db.bookChapterPages.get(key);
}

export async function saveChapterPageMap(map: ChapterPageMap): Promise<void> {
  await db.bookChapterPages.put({ ...map, updatedAt: Date.now() });
}

function snapshotProgress(progress: Progress | undefined): ProgressSnapshot {
  if (!progress) return { fraction: 0 };
  return {
    fraction: progress.fraction, cfi: progress.cfi, index: progress.index,
    location: progress.location, percent: progress.percent,
  };
}

/** Start a finished book's explicit reread without changing its finished status. */
export async function startReread(id: string): Promise<Book | undefined> {
  const now = Date.now();
  const origin = snapshotProgress(await db.progress.get(id));
  await db.transaction('rw', [db.books, db.progress], async () => {
    await db.progress.put({ bookId: id, fraction: 0, index: 0, percent: 0, updatedAt: now, dirty: true, hlc: nextHlc() });
    await db.books.update(id, {
      rereading: true, rereadStartedAt: now, rereadOrigin: origin,
      dirty: true, updatedAt: now, hlc: nextHlc(),
    });
  });
  return db.books.get(id);
}

/** Leave an active reread and restore the saved original progress. */
export async function exitReread(id: string): Promise<Book | undefined> {
  const book = await db.books.get(id);
  if (!book?.rereading) return book;
  const origin = book.rereadOrigin ?? { fraction: 0 };
  const now = Date.now();
  await db.transaction('rw', [db.books, db.progress], async () => {
    await db.progress.put({ bookId: id, ...origin, updatedAt: now, dirty: true, hlc: nextHlc() });
    await db.books.update(id, { rereading: false, rereadOrigin: undefined, dirty: true, updatedAt: now, hlc: nextHlc() });
  });
  return db.books.get(id);
}

/** Finish an active reread without touching the finished date or yearly count. */
export async function finishReread(id: string): Promise<Book | undefined> {
  const book = await db.books.get(id);
  if (!book?.rereading) return book;
  const now = Date.now();
  await db.books.update(id, {
    rereading: false, rereadOrigin: undefined, rereadCount: (book.rereadCount ?? 0) + 1,
    dirty: true, updatedAt: now, hlc: nextHlc(),
  });
  return db.books.get(id);
}

export async function getProgress(bookId: string): Promise<Progress | undefined> {
  return db.progress.get(bookId);
}

export async function saveProgress(bookId: string, patch: Partial<Progress>): Promise<void> {
  const cur = await db.progress.get(bookId);
  const next: Progress = {
    bookId,
    fraction: patch.fraction ?? cur?.fraction ?? 0,
    cfi: patch.cfi ?? cur?.cfi,
    index: patch.index ?? cur?.index,
    location: patch.location ?? cur?.location,
    percent: patch.percent ?? cur?.percent,
    updatedAt: Date.now(),
    dirty: true,
    hlc: nextHlc(),
  };
  await db.progress.put(next);
  await db.books.update(bookId, { lastOpenedAt: Date.now() });
}

/** Account for characters read: record a reading session when it is interrupted (page turn covered etc.) */
export async function recordSession(s: Omit<ReadingSession, 'id' | 'updatedAt' | 'hlc' | 'dirty'>): Promise<void> {
  const id = s.bookId + ':' + s.startedAt;
  const cur = await db.sessions.get(id);
  const next: ReadingSession = {
    ...s,
    id,
    updatedAt: Date.now(),
    dirty: true,
    hlc: nextHlc(),
  };
  await db.sessions.put({ ...(cur ?? {}), ...next });
}

export async function addAnnotation(a: Omit<Annotation, 'id' | 'createdAt' | 'updatedAt' | 'dirty' | 'hlc'>): Promise<Annotation> {
  const now = Date.now();
  const ann: Annotation = {
    ...a,
    id: randomId('a'),
    createdAt: now,
    updatedAt: now,
    dirty: true,
    hlc: nextHlc(),
  };
  await db.annotations.put(ann);
  return ann;
}

export async function updateAnnotation(id: string, patch: Partial<Annotation>) {
  await db.annotations.update(id, { ...patch, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function deleteAnnotation(id: string) {
  await db.annotations.update(id, { deleted: true, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function addBookmark(b: Omit<Bookmark, 'id' | 'createdAt' | 'updatedAt' | 'dirty' | 'hlc'>): Promise<Bookmark> {
  const now = Date.now();
  const bm: Bookmark = { ...b, id: randomId('m'), createdAt: now, updatedAt: now, dirty: true, hlc: nextHlc() };
  await db.bookmarks.put(bm);
  return bm;
}

export async function deleteBookmark(id: string) {
  await db.bookmarks.update(id, { deleted: true, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function setMeta(key: string, value: string) {
  await db.meta.put({ key, value });
}

export async function getMeta(key: string): Promise<string | undefined> {
  return (await db.meta.get(key))?.value;
}

export async function clearAllLocalData() {
  // Dexie 4's typed overloads support at most five variadic tables; use the
  // array form for the full set of tables instead.
  await db.transaction('rw', [db.books, db.files, db.progress, db.annotations, db.bookmarks, db.sessions, db.meta, db.fonts, db.collections, db.bookChapters, db.bookChapterPages], async () => {
    await Promise.all([
      db.books.clear(), db.files.clear(), db.progress.clear(), db.annotations.clear(),
      db.bookmarks.clear(), db.sessions.clear(), db.meta.clear(), db.fonts.clear(), db.collections.clear(),
      db.bookChapters.clear(), db.bookChapterPages.clear(),
    ]);
  });
}

export async function listCollections(): Promise<Collection[]> {
  return db.collections.filter(c => !c.deleted).toArray();
}

export async function addCollection(name: string, parentId?: string): Promise<Collection> {
  const now = Date.now();
  const col: Collection = {
    id: randomId('c'),
    name,
    ...(parentId ? { parentId } : {}),
    createdAt: now,
    updatedAt: now,
    dirty: true,
    hlc: nextHlc(),
  };
  await db.collections.put(col);
  return col;
}

export async function renameCollection(id: string, name: string) {
  await db.collections.update(id, { name, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function deleteCollection(id: string) {
  await db.transaction('rw', [db.collections, db.books], async () => {
    const all = await db.collections.filter(c => !c.deleted).toArray();
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of all) {
        if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
      }
    }
    for (const categoryId of ids) {
      await db.collections.update(categoryId, { deleted: true, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
    }
    const books = await db.books.filter(b => !!b.collectionId && ids.has(b.collectionId)).toArray();
    for (const b of books) {
      await db.books.update(b.id, { collectionId: undefined, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
    }
  });
}

export async function setBookCollection(id: string, collectionId?: string) {
  await db.books.update(id, { collectionId, updatedAt: Date.now(), dirty: true, hlc: nextHlc() });
}

export async function listFonts(): Promise<FontEntry[]> {
  return db.fonts.filter(f => !f.deleted).toArray();
}

export async function addFont(entry: Omit<FontEntry, 'id' | 'addedAt' | 'dirty' | 'hlc'>): Promise<FontEntry> {
  const row: FontEntry = { ...entry, id: randomId('f'), addedAt: Date.now(), dirty: true, hlc: nextHlc() };
  await db.fonts.put(row);
  return row;
}

export async function updateFont(id: string, patch: Partial<FontEntry>) {
  await db.fonts.update(id, { ...patch, dirty: true, hlc: nextHlc() });
}

export async function deleteFont(id: string) {
  await db.fonts.update(id, { deleted: true, dirty: true, hlc: nextHlc() });
}

/** Load fonts + collections into memory (used by the app shell after sign-in). */
export async function loadFontsAndCollections(): Promise<{ fonts: FontEntry[]; collections: Collection[] }> {
  const [fonts, collections] = await Promise.all([listFonts(), listCollections()]);
  return { fonts, collections };
}
