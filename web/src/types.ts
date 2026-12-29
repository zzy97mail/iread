export type BookFormat = 'epub' | 'pdf' | 'txt' | 'mobi' | 'azw3' | 'fb2' | 'cbz' | 'fbz';
export type BookStatus = 'want' | 'reading' | 'finished' | 'shelved' | 'dropped';

export interface Book {
  id: string;
  title: string;
  author: string;
  format: BookFormat;
  size: number;
  sha256: string;
  blobId?: string;
  addedAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  totalChars?: number;
  cover?: string;
  status?: BookStatus;
  /** shelf group (collection id), undefined = ungrouped */
  collectionId?: string;
  tags?: string[];
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
  /** local: file is in local IndexedDB; server: only metadata known, download on demand */
  source?: 'local' | 'server';
}

export interface Progress {
  bookId: string;
  cfi?: string;
  fraction: number;
  index?: number;
  location?: number;
  percent?: number;
  updatedAt: number;
  deviceId?: string;
  dirty?: boolean;
  hlc?: string;
  deleted?: boolean;
}

export interface Annotation {
  id: string;
  bookId: string;
  type: 'highlight' | 'underline' | 'note';
  cfi: string;
  text: string;
  note?: string;
  color: string;
  chapter?: string;
  percent?: number;
  /** Fixed-layout anchor (PDF page index plus rects normalized to the page). */
  locator?: PdfLocator;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
}

export interface Bookmark {
  id: string;
  bookId: string;
  cfi: string;
  fraction: number;
  text?: string;
  chapter?: string;
  /** Fixed-layout page anchor, used when cfi is unavailable. */
  locator?: PdfLocator;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
}

export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfLocator {
  /** 0-based spine/page index. */
  page: number;
  rects: PdfRect[];
}

export interface ReadingSession {
  id: string;
  bookId: string;
  startedAt: number;
  endedAt: number;
  activeSeconds: number;
  /** characters traversed during this session (estimate from page progress) */
  chars?: number;
  dayKey: string;
  updatedAt: number;
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
}

export interface UserInfo {
  id: number;
  username: string;
  isAdmin: boolean;
  quotaBytes: number;
  usedBytes: number;
  mustChangePassword: boolean;
}

export interface ServerSettings {
  server: { storage: string; blobMode: string; presign: boolean; maxBookBytes: number };
  user: UserInfo;
}

export interface ReaderSettings {
  theme: 'paper' | 'sepia' | 'night' | 'oled' | 'eink';
  fontSize: number;
  lineHeight: number;
  fontFamily: string;
  /** UI (interface) font: 'default' or a custom font family name */
  uiFont?: string;
  justify: boolean;
  hyphenate: boolean;
  /** first-line indent for flowing EPUB paragraphs */
  indent: boolean;
  fontBold: boolean;
  /** max width of the reading column in px when in scrolled mode */
  flow: 'paginated' | 'scrolled';
  gap: number;
  margin: number;
  maxColumnCount: number;
  eink: boolean;
  einkRefreshEvery: number;
  idleTimeout: number;
  pageTurnAnimation: boolean;
  /** tap the left/right area of the page to turn pages */
  tapToTurn: boolean;
  /** hide the header while reading; follow the browser fullscreen state */
  immersive: boolean;
}

export interface SyncMeta {
  key: string;
  value: string;
}

/** A user-uploaded font file. `data` stays local; `blobId` carries it across devices. */
export interface FontEntry {
  id: string;
  /** display name shown in settings */
  name: string;
  /** sanitized CSS font-family name */
  family: string;
  fileName: string;
  size: number;
  addedAt: number;
  sha256?: string;
  blobId?: string;
  data?: Blob;
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
}

export interface Collection {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
  dirty?: boolean;
  hlc?: string;
}
