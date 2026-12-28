import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { addAnnotation, addBookmark, db, deleteAnnotation, deleteBook, deleteBookmark, deleteCollection, getProgress, getSettings, importBook, listCollections, listFonts, loadFontsAndCollections, saveProgress, saveSettings, selectAccountDatabase, setBookCollection, setBookStatus, updateAnnotation, updateBookMeta, addCollection } from './lib/db';
import { useReadingClock } from './lib/useReadingClock';
import { ApiError, fetchMe, getToken, login, logout, register, setToken, rememberAccount, offlineAccount } from './lib/api';
import { fetchBookFile, getSyncState, subscribeSync, startAutoSync, stopAutoSync, syncNow } from './lib/sync';
import type { Annotation, Book, Bookmark, Collection, FontEntry, ReaderSettings, UserInfo } from './types';
import { decodeText, formatBytes, SUPPORTED_FORMATS } from './lib/util';
import { Admin, PasswordChange } from './Admin';
import { Stats } from './Stats';
import { BookSearch, type SearchView } from './BookSearch';
import { clearMarks, markInk, paintMarks, revealText, selectedText } from './lib/textAnchors';
import { MARK_COLORS, markColor } from './lib/textAnchors';
import { ensureFontReady, ensureFontsLoaded, fontFaceCss, fontStack, isCustomFontFamily } from './lib/fonts';
import { Notes } from './Notes';
import { extractBookMetadata, shrinkCover } from './lib/metadata';
import { Settings } from './Settings';
import { parseTxtChapters, chapterAt } from './lib/txt';

type Page = 'shelf' | 'notes' | 'stats' | 'settings' | 'admin';

function resetSession() {
  stopAutoSync();
  setToken('');
  window.location.reload();
}

export default function App() {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [page, setPage] = useState<Page>('shelf');
  const [books, setBooks] = useState<Book[]>([]);
  const [settings, setSettings] = useState<ReaderSettings | null>(null);
  const [fonts, setFonts] = useState<FontEntry[]>([]);
  const [reading, setReading] = useState<{ book: Book; settings: ReaderSettings; anchor?: { cfi?: string; fraction?: number } } | null>(null);
  const [toast, setToast] = useState('');
  const [booting, setBooting] = useState(() => !!getToken());
  const [bootError, setBootError] = useState('');
  const [offline, setOffline] = useState(!navigator.onLine);
  const [syncState, setSyncState] = useState(getSyncState);
  const [changingPassword, setChangingPassword] = useState(false);
  const load = useCallback(async () => {
    const [all, prefs, files] = await Promise.all([
      db.books.filter(b => !b.deleted).toArray(), getSettings(), db.files.toCollection().primaryKeys(),
    ]);
    const available = new Set(files);
    for (const book of all) book.source = available.has(book.id) ? 'local' : 'server';
    setBooks(all.sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt)));
    setSettings(prefs);
    await ensureFontsLoaded().then(setFonts).catch(() => setFonts([]));
  }, []);

  useEffect(() => {
    if (!getToken()) return;
    let cancelled = false;
    const boot = async () => {
      let account: UserInfo;
      try {
        account = await fetchMe();
        if (cancelled) return;
        rememberAccount(account);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) { setToken(''); return; }
        const cached = error instanceof ApiError && error.status === 0 && offlineAccount();
        if (!cached) throw error;
        account = cached;
        setOffline(true);
      }
      selectAccountDatabase(account.id);
      if (!account.mustChangePassword) await load();
      if (!cancelled) setUser(account);
    };
    void boot().catch(err => {
      if (!cancelled) setBootError(err instanceof Error ? err.message : '无法加载账号');
    }).finally(() => { if (!cancelled) setBooting(false); });
    return () => { cancelled = true; };
  }, [load]);

  const reconnect = useCallback(async () => {
    if (!user || !navigator.onLine || !getToken()) return;
    try {
      const account = await fetchMe();
      if (account.id !== user.id) return resetSession();
      rememberAccount(account);
      setOffline(false);
      setUser(account);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return resetSession();
      setOffline(true);
    }
  }, [user]);

  useEffect(() => {
    if (!user || user.mustChangePassword) return;
    const disconnected = () => { setOffline(true); setPage(p => p === 'admin' ? 'shelf' : p); };
    window.addEventListener('offline', disconnected);
    window.addEventListener('online', reconnect);
    const retry = offline ? window.setInterval(reconnect, 15000) : undefined;
    const unsubscribe = subscribeSync(s => {
      setSyncState(s);
      if (s.unauthorized) { resetSession(); return; }
      if (!s.running && s.lastSyncedAt) void load().catch(() => setToast('无法刷新书架'));
    });
    if (!offline && navigator.onLine) {
      startAutoSync();
      void syncNow({ why: 'sign-in' });
    }
    return () => {
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('online', reconnect);
      window.clearInterval(retry);
      unsubscribe(); stopAutoSync();
    };
  }, [user, load, offline, reconnect]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const family = settings?.uiFont;
    if (!family || family === 'default') return;
    // A font synced from another device may only have metadata here; fetch its bytes on demand.
    void ensureFontReady(family).catch(() => undefined);
  }, [settings?.uiFont]);

  const signOut = async () => {
    stopAutoSync();
    try { if (navigator.onLine) await logout(); } finally { resetSession(); }
  };
  if (booting) return <main className="page-content" role="status">正在加载书架…</main>;
  if (bootError) return <main className="page-content"><p role="alert">{bootError}</p><button onClick={() => window.location.reload()}>重试</button><button onClick={resetSession}>返回登录</button></main>;
  if (!user) return <AuthScreen onAuthed={token => { setToken(token); window.location.reload(); }} />;
  if (user.mustChangePassword || changingPassword) return <PasswordChange onDone={resetSession} onCancel={() => void signOut()} />;
  if (!settings) return null;
  if (reading) return <Reader {...reading} onClose={() => { setReading(null); void load(); }} />;
  const uiStyle = settings.uiFont && settings.uiFont !== 'default'
    ? ({ '--ui-font': fontStack(settings.uiFont) } as CSSProperties) : undefined;

  const handleImport = async (files: File[]) => {
    let count = 0, failure = '';
    for (const file of files) {
      try { await importBook(file); count++; }
      catch (err) { failure = err instanceof Error ? err.message : '无法保存文件'; }
    }
    await load();
    setToast(`已导入 ${count} 本书` + (failure ? `，${files.length - count} 本失败：${failure}` : ''));
  };
  const sync = async () => {
    if (offline) {
      if (!navigator.onLine) return setToast('已离线，更改保留在本机，联网后自动同步');
      return reconnect();
    }
    const result = await syncNow({ why: 'manual' });
    setToast(result.lastError ?? (result.running ? '正在同步' : '同步完成'));
  };
  const pages = [['shelf', '我的书架', '书架'], ['notes', '我的笔记', '笔记'], ['stats', '阅读统计', '统计'], ['settings', '阅读设置', '设置'], ['admin', '管理控制台', '管理']] as const;
  return <div className={`app-shell theme-${settings.theme}`} style={uiStyle}>
    <aside className="sidebar">
      <div className="brand"><span>iR</span><small>iRead</small></div>
      <nav>{pages.map(([key, label]) => key === 'admin' && (!user.isAdmin || offline) ? null :
        <button key={key} className={page === key ? 'active' : ''} aria-current={page === key ? 'page' : undefined} onClick={() => setPage(key)}>{label}</button>)}</nav>
      <div className="sidebar-bottom"><div className="user-chip"><div className="avatar">{user.username.slice(0, 1).toUpperCase()}</div><div><strong>{user.username}</strong><small>{user.isAdmin ? '管理员' : '读者'}</small></div></div>
        <button className="logout" onClick={() => void signOut()}>退出登录</button></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><span>{pages.find(row => row[0] === page)?.[2]}</span>
        <button className="sync-button" disabled={syncState.running && !offline} onClick={() => void sync()}>
          {offline ? '离线 · 等待联网' : syncState.running ? '正在同步…' : syncState.lastError ? '重试同步' : '↻ 同步'}
        </button>
      </header>
      {!offline && syncState.lastError && <p className="sync-error" role="alert">{syncState.lastError}</p>}
      {page === 'shelf' && <Shelf books={books} onImport={handleImport} onOpen={book => {
        if (!book.status || book.status === 'want') void setBookStatus(book.id, 'reading');
        setReading({ book, settings });
      }} reload={load} notify={setToast} offline={offline} />}
      {page === 'notes' && <Notes books={books} onOpen={(bookId, anchor) => {
        const book = books.find(b => b.id === bookId);
        if (!book) return setToast('找不到这本书，可能已移出书架');
        if (book.source === 'server') return setToast('请先在书架下载这本书，再定位原文');
        if (!book.status || book.status === 'want') void setBookStatus(book.id, 'reading');
        setReading({ book, settings, anchor });
      }} />}
      {page === 'stats' && <Stats books={books} />}
      {page === 'settings' && <><Settings settings={settings} fonts={fonts} onSave={patch => { setSettings(prev => prev ? { ...prev, ...patch } : prev); void saveSettings(patch).catch(() => { setToast('设置保存失败'); void getSettings().then(setSettings); }); }}
        onFontsChanged={async () => { try { setFonts(await ensureFontsLoaded()); } catch { setToast('无法读取字体'); } }} notify={setToast} />
        <div className="account-tools"><span>{user.username}</span><button disabled={offline} onClick={() => setChangingPassword(true)}>修改密码</button><button onClick={() => void signOut()}>退出当前账号</button></div></>}
      {page === 'admin' && user.isAdmin && !offline && <Admin user={user} />}
    </main>
    {toast && <div className="toast" role="status">{toast}</div>}
  </div>;
}

function Shelf({ books, onImport, onOpen, reload, notify, offline }: {
  books: Book[]; onImport: (files: File[]) => void; onOpen: (book: Book) => void;
  reload: () => Promise<void>; notify: (message: string) => void; offline: boolean;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'reading' | 'finished' | 'local'>('all');
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<{ book: Book; title: string; author: string; cover?: string } | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [collectionId, setCollectionId] = useState('all');
  useEffect(() => { void listCollections().then(setCollections).catch(() => setCollections([])); }, [books]);
  const shown = books.filter(b => `${b.title} ${b.author}`.toLowerCase().includes(query.trim().toLowerCase()) &&
    (filter === 'all' || (filter === 'local' ? b.source === 'local' : b.status === filter)) &&
    (collectionId === 'all' || b.collectionId === collectionId));
  const saveMeta = async () => {
    if (!editing || !editing.title.trim()) return;
    try {
      await updateBookMeta(editing.book.id, { title: editing.title.trim(), author: editing.author.trim() || '未知作者', ...(editing.cover ? { cover: editing.cover } : {}) });
      setEditing(null); await reload(); notify('书籍信息已更新');
    } catch { notify('无法保存书籍信息'); }
  };
  const pullMeta = async (book: Book) => {
    const file = await db.files.get(book.id);
    if (!file) return notify('请先下载本机文件再提取元数据');
    try {
      const meta = await extractBookMetadata(new File([file.blob], file.name));
      setEditing({ book, title: meta.title || book.title, author: meta.author || book.author, cover: meta.cover || book.cover });
      notify(meta.title || meta.author || meta.cover ? '已读取文件内嵌信息' : '文件中没有可用的标题、作者或封面，请手动填写');
    } catch { notify('无法读取文件元数据'); }
  };
  const newCollection = async () => {
    const name = prompt('合集名称');
    if (!name?.trim()) return;
    try { await addCollection(name.trim()); setCollections(await listCollections()); } catch { notify('无法创建合集'); }
  };
  const removeCollection = async () => {
    const id = collectionId;
    const col = collections.find(c => c.id === id);
    if (!col || !confirm(`删除合集“${col.name}”？书籍会保留在书架上。`)) return;
    try { await deleteCollection(id); setCollectionId('all'); setCollections(await listCollections()); await reload(); } catch { notify('无法删除合集'); }
  };
  const download = async (book: Book) => {
    setBusy(book.id);
    try {
      if (!await fetchBookFile(book)) throw new Error('文件尚未上传，请在原设备同步');
      await reload();
      notify('已下载到本机');
    } catch (error) { notify(error instanceof Error ? error.message : '下载失败，请重试'); }
    finally { setBusy(''); }
  };
  const remove = async (book: Book) => {
    if (!confirm(`确定从所有设备的书架移除《${book.title}》吗？本机副本也会删除。`)) return;
    await deleteBook(book.id); await reload();
  };
  return <section className="page-content">
    <div className="page-heading"><div><p className="eyebrow">LIBRARY</p><h1>我的书架</h1>
      <p className="muted">共 {books.length} 本 · 本机可读 {books.filter(b => b.source === 'local').length} 本</p></div>
      <label className="import-button">＋ 导入书籍<input type="file" multiple accept={SUPPORTED_FORMATS.map(ext => '.' + ext).join(',')} onChange={e => {
        const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) onImport(files);
      }} /></label>
    </div>
    <div className="shelf-toolbar"><input className="search" aria-label="搜索书名或作者" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索书名或作者…" />
      <div className="filter-tabs">{([['all','全部'], ['reading','在读'], ['finished','已读'], ['local','本机']] as const).map(([k, label]) =>
        <button key={k} className={filter === k ? 'active' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}</button>)}</div>
      <select className="shelf-collection" aria-label="按合集筛选" value={collectionId} onChange={e => setCollectionId(e.target.value)}>
        <option value="all">全部合集</option>
        {collections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <button className="tiny-button add-collection" onClick={() => void newCollection()}>新建合集</button>
      {collectionId !== 'all' && <button className="tiny-button add-collection" onClick={() => void removeCollection()}>删除合集</button>}
    </div>
    {editing && <div className="meta-editor" role="dialog" aria-label="编辑书籍信息">
      <label>书名<input aria-label="编辑书名" value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value })} /></label>
      <label>作者<input aria-label="编辑作者" value={editing.author} onChange={e => setEditing({ ...editing, author: e.target.value })} /></label>
      <label>封面图片（可选）<input aria-label="上传封面" type="file" accept="image/*" onChange={async e => {
        const file = e.target.files?.[0]; e.target.value = '';
        if (!file) return;
        try { const cover = await shrinkCover(file); if (!cover) return notify('无法处理这张封面'); setEditing(prev => prev ? { ...prev, cover } : prev); }
        catch { notify('无法处理这张封面'); }
      }} /></label>
      {editing.cover && <img className="meta-cover-preview" src={editing.cover} alt="封面预览" />}
      <div className="meta-actions">
        <button className="primary" onClick={() => void saveMeta()}>保存</button>
        <button className="secondary" onClick={() => { setEditing(null); void pullMeta(editing.book); }}>从文件读取</button>
        <button className="secondary" onClick={() => setEditing(null)}>取消</button>
        <select aria-label="归属合集" value={editing.book.collectionId || ''} onChange={async e => {
          const id = e.target.value || undefined;
          try { await setBookCollection(editing.book.id, id); setEditing({ ...editing, book: { ...editing.book, collectionId: id } }); await reload(); }
          catch { notify('无法保存合集'); }
        }}>
          <option value="">未归类</option>
          {collections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
    </div>}
    {!shown.length ? <div className="empty-state"><h3>{books.length ? '没有符合条件的书' : '书架还是空的'}</h3><p>{books.length ? '试试其他书名或筛选条件。' : '导入一本 EPUB、PDF、TXT 或漫画，开始阅读。'}</p></div> :
      <div className="book-grid">{shown.map(book => {
        const remote = book.source === 'server';
        return <article className="book-card" key={book.id}>
          <button className="cover" aria-label={`${remote ? '下载' : '阅读'}《${book.title}》`} disabled={remote && (offline || !!busy)} onClick={() => remote ? void download(book) : onOpen(book)}>
            {book.cover ? <img className="cover-image" src={book.cover} alt="" /> : <span>{book.title.slice(0, 1)}</span>}<small>{formatLabel[book.format] || book.format.toUpperCase()}</small>
          </button>
          <div className="book-meta"><h3 title={book.title}>{book.title}</h3><p>{book.author}</p>
            {remote ? <button className="download-book" disabled={offline || !!busy} onClick={() => void download(book)}>{busy === book.id ? '下载中…' : offline ? '未下载' : `下载 · ${formatBytes(book.size)}`}</button> :
              <button className="tiny-button" onClick={async () => { await setBookStatus(book.id, book.status === 'finished' ? 'reading' : 'finished'); await reload(); }}>{book.status === 'finished' ? '标为在读' : '标为已读'}</button>}
            <div className="book-foot"><span>{formatDate(book.lastOpenedAt)}</span><button disabled={!!busy} className="tiny-button" onClick={() => setEditing({ book, title: book.title, author: book.author, cover: book.cover })}>编辑</button><button disabled={!!busy} className="tiny-button" onClick={() => void remove(book)}>移除</button></div>
          </div>
        </article>;
      })}</div>}
  </section>;
}

const formatDate = (n?: number) => n ? new Date(n).toLocaleDateString('zh-CN') : '尚未阅读';
const formatLabel: Record<string, string> = { epub: 'EPUB', pdf: 'PDF', txt: 'TXT', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', fbz: 'FB2' };

function AuthScreen({ onAuthed }: { onAuthed: (token: string, user: UserInfo) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { const result = mode === 'login' ? await login(username, password) : await register(username, password); onAuthed(result.token, result.user); }
    catch (err) { setError(err instanceof Error ? err.message : '操作失败'); } finally { setBusy(false); }
  };
  return <div className="auth-shell"><div className="auth-card"><div className="brand-mark">i<span>R</span></div><p className="eyebrow">PERSONAL READING SPACE</p><h1>{mode === 'login' ? '欢迎回来' : '创建你的账户'}</h1><p className="muted">在每一次翻页之间，保留一点自己的时间。</p><form onSubmit={submit}><label>用户名<input value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required minLength={2} /></label><label>密码<input value={password} onChange={e => setPassword(e.target.value)} type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={6} /></label>{error && <div className="error-text">{error}</div>}<button className="primary wide" disabled={busy}>{busy ? '请稍候…' : mode === 'login' ? '进入书架' : '注册并开始阅读'}</button></form><button className="link-button" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }}>{mode === 'login' ? '还没有账户？立即注册' : '已有账户？返回登录'}</button></div></div>;
}

type TocItem = { label: string; href?: string; subitems?: TocItem[] };
type TextMark = { value: string; color: string };
type Draw = (rects: DOMRectList, options?: { color?: string; writingMode?: string; width?: number }) => SVGElement;
type SelectionQuote = { cfi: string; text: string; chapter?: string };

function Contents({ items, current, jump }: { items: TocItem[]; current: string; jump: (href: string) => void }) {
  return <ul className="reader-toc">{items.map((item, i) => <li key={i}>
    {item.href ? <button type="button" onClick={() => jump(item.href!)} aria-current={current === item.href ? 'location' : undefined}>{item.label || '未命名章节'}</button> : <span>{item.label}</span>}
    {!!item.subitems?.length && <Contents items={item.subitems} current={current} jump={jump} />}
  </li>)}</ul>;
}

type FoliateView = HTMLElement & SearchView & {
  book: { toc?: TocItem[]; destroy?(): void | Promise<void> };
  isFixedLayout: boolean;
  renderer: HTMLElement & { setStyles?(css: string): void };
  resolveNavigation(target: string): { index: number } | undefined;
  addAnnotation(mark: TextMark): Promise<unknown>;
  deleteAnnotation(mark: TextMark): Promise<unknown>;
  open(file: File): Promise<void>;
  init(options: { lastLocation?: string; showTextStart: boolean }): Promise<void>;
  goTo(target: string): Promise<unknown>;
  goToFraction(fraction: number): Promise<unknown>;
  close(): void;
  prev(): Promise<void>;
  next(): Promise<void>;
};

function disposeView(el: FoliateView) {
  try { el.close(); } finally {
    void Promise.resolve(el.book?.destroy?.()).catch(() => undefined);
  }
}

function Reader({ book, settings, onClose, anchor }: { book: Book; settings: ReaderSettings; onClose: () => void; anchor?: { cfi?: string; fraction?: number } }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<FoliateView | null>(null);
  const textView = useRef<HTMLPreElement | null>(null);
  // Jump target requested when opening from "我的笔记"; applied once after the book is ready.
  const initialAnchor = useRef(anchor);
  const location = useRef('');
  const currentDoc = useRef<Document | null>(null);
  const marks = useRef<Annotation[]>([]);
  const chapter = useRef('');
  const selection = useRef<SelectionQuote | null>(null);
  const pending = useRef(Promise.resolve());
  const shortcut = useRef<(event: KeyboardEvent) => void>(() => {});
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(0);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [noteText, setNoteText] = useState('');
  const [showTools, setShowTools] = useState(false);
  const [showContents, setShowContents] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(!settings.immersive);
  const [fullscreenActive, setFullscreenActive] = useState(() => !!document.fullscreenElement);
  const immersive = (settings.immersive || fullscreenActive) && !chromeVisible;
  const immersiveRef = useRef(immersive);
  immersiveRef.current = immersive;
  const autoHide = settings.immersive || fullscreenActive;
  useEffect(() => {
    if (fullscreenActive) return;
    setChromeVisible(!settings.immersive);
  }, [settings.immersive]);
  const autoHideRef = useRef(autoHide);
  autoHideRef.current = autoHide;
  useEffect(() => {
    const onFullscreenChange = () => {
      const active = !!document.fullscreenElement;
      setFullscreenActive(active);
      // Entering fullscreen always starts clean; leaving it returns to the saved immersive setting.
      setChromeVisible(!active && !settings.immersive);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [settings.immersive]);
  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { /* Fullscreen is unavailable in this browser and may be blocked outside a user gesture. */ }
  };
  const [toc, setToc] = useState<TocItem[]>([]);
  const [currentHref, setCurrentHref] = useState('');
  const [quote, setQuote] = useState<SelectionQuote | null>(null);
  const [saving, setSaving] = useState(false);
  const [inkColor, setInkColor] = useState<string>('gold');
  const scanned = useRef(0);
  const clock = useReadingClock(book.id, ready && !showTools && !showContents, settings.idleTimeout, () => scanned.current);
  const { interact } = clock;
  const changeQuote = (value: SelectionQuote | null) => { selection.current = value; setQuote(value); };
  const lastProgress = useRef(0);
  useEffect(() => {
    if (!ready) { scanned.current = 0; return; }
    scanned.current = 0;
    lastProgress.current = progress;
    const timer = window.setInterval(() => {
      if (progress > lastProgress.current) scanned.current += Math.round((progress - lastProgress.current) * (book.totalChars || 0));
      lastProgress.current = progress;
    }, 2000);
    return () => {
      window.clearInterval(timer);
      if (progress > lastProgress.current) scanned.current += Math.round((progress - lastProgress.current) * (book.totalChars || 0));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, book.id, book.totalChars]);
  useEffect(() => {
    const container = host.current!;
    const controller = new AbortController();
    const { signal } = controller;
    const persist = (fraction: number, cfi?: string, index?: number) => {
      if (signal.aborted) return;
      const value = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
      location.current = cfi ?? '';
      setProgress(value);
      pending.current = pending.current.then(() => saveProgress(book.id, { fraction: value, percent: value, cfi, index }))
        .catch(() => { if (!signal.aborted) setError('无法保存阅读进度'); });
    };
    void (async () => {
      try {
        const [blob, saved, annotations, bookmarks] = await Promise.all([
          fetchBookFile(book), getProgress(book.id),
          db.annotations.where('bookId').equals(book.id).filter(x => !x.deleted).toArray(),
          db.bookmarks.where('bookId').equals(book.id).filter(x => !x.deleted).toArray(),
        ]);
        if (signal.aborted) return;
        marks.current = annotations;
        setAnnotations(annotations);
        setBookmarks(bookmarks);
        if (!blob) throw new Error('找不到书籍文件，请联网同步或重新导入');
        if (book.format === 'txt') {
          const contents = decodeText(await blob.arrayBuffer());
          if (signal.aborted) return;
          const pre = document.createElement('pre');
          pre.className = 'txt-reader';
          pre.textContent = contents;
          pre.style.fontSize = `${settings.fontSize}px`;
          pre.style.lineHeight = String(settings.lineHeight);
          pre.style.fontFamily = fontStack(settings.fontFamily);
          pre.style.textAlign = settings.justify ? 'justify' : 'start';
          pre.style.fontWeight = settings.fontBold ? '700' : '400';
          pre.style.textAlignLast = settings.justify ? 'start' : 'start';
          if (isCustomFontFamily(settings.fontFamily)) {
            const css = await fontFaceCss(settings.fontFamily);
            const face = document.createElement('style');
            face.textContent = css;
            container.replaceChildren(face, pre);
          } else container.replaceChildren(pre);
          const chapters = parseTxtChapters(contents);
          setToc(chapters.map(ch => ({ label: ch.label, href: `txt:${ch.offset}` })));
          const syncChapter = (fraction: number) => {
            const ch = chapterAt(chapters, fraction, contents.length);
            if (ch) { chapter.current = ch.label; setCurrentHref(`txt:${ch.offset}`); }
          };
          syncChapter(saved?.fraction ?? 0);
          textView.current = pre;
          paintMarks(pre, marks.current);
          document.addEventListener('selectionchange', () => {
            const selected = selectedText(pre);
            if (selected) changeQuote(selected);
          }, { signal });
          pre.addEventListener('pointerdown', (event) => {
            changeQuote(null);
            CSS.highlights?.delete('iread-match');
            const rect = pre.getBoundingClientRect();
            const ratio = (event.clientX - rect.left) / rect.width;
            // In immersive/fullscreen reading the toolbar is hidden until the center is tapped.
            if (autoHideRef.current && ratio >= 0.28 && ratio <= 0.72) { setChromeVisible(v => !v); return; }
            if (!settings.tapToTurn || document.getSelection()?.toString().trim()) return;
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            if (ratio < 0.28) { event.preventDefault(); pre.scrollTop -= pre.clientHeight * 0.9; }
            else if (ratio > 0.72) { event.preventDefault(); pre.scrollTop += pre.clientHeight * 0.9; }
          }, { signal });
          pre.scrollTop = (saved?.fraction ?? 0) * (pre.scrollHeight - pre.clientHeight);
          const jumpTo = initialAnchor.current;
          if (jumpTo) {
            if (jumpTo.cfi) revealText(pre, jumpTo.cfi, jumpTo.fraction ?? saved?.fraction ?? 0);
            else if (jumpTo.fraction != null) pre.scrollTop = jumpTo.fraction * (pre.scrollHeight - pre.clientHeight);
          }
          setProgress(saved?.fraction ?? 0);
          pre.addEventListener('scroll', () => {
            const f = pre.scrollTop / Math.max(1, pre.scrollHeight - pre.clientHeight);
            persist(f);
            syncChapter(f);
          }, { passive: true, signal });
        } else {
          await import(/* @vite-ignore */ new URL('/foliate/view.js', window.location.href).href);
          const { Overlayer } = await import(/* @vite-ignore */ new URL('/foliate/overlayer.js', window.location.href).href) as { Overlayer: { underline: Draw; highlight: Draw } };
          if (signal.aborted) return;
          const el = document.createElement('foliate-view') as FoliateView;
          el.className = 'foliate-host';
          container.replaceChildren(el);
          // CBZ/FB2 detection also checks the file name; cloud downloads are Blobs.
          await el.open(new File([blob], `${book.title}.${book.format}`, { type: blob.type }));
          if (signal.aborted) { disposeView(el); return; }
          view.current = el;
          setToc(el.book.toc ?? []);
          const eink = settings.eink || settings.theme === 'eink';
          el.renderer.setAttribute('flow', eink ? 'paginated' : settings.flow);
          el.renderer.setAttribute('gap', `${settings.gap}%`);
          el.renderer.setAttribute('margin', `${settings.margin}px`);
          el.renderer.setAttribute('max-column-count', String(eink ? 1 : settings.maxColumnCount));
          el.renderer.toggleAttribute('animated', settings.pageTurnAnimation && !eink);
          const customFont = isCustomFontFamily(settings.fontFamily) ? settings.fontFamily : '';
          if (customFont) await ensureFontReady(customFont).catch(() => undefined);
          const faceCss = customFont ? await fontFaceCss(customFont).catch(() => '') : '';
          const font = customFont || (['serif', 'sans-serif', 'system-ui'].includes(settings.fontFamily) ? settings.fontFamily : 'serif');
          const dark = settings.theme === 'night' || settings.theme === 'oled';
          el.renderer.setStyles?.(`${faceCss} html, body { background: ${dark ? '#181818' : eink ? '#fff' : '#fbf8f0'} !important; color: ${dark ? '#eee' : '#171717'} !important; } body, p { font-family: ${fontStack(font)} !important; font-size: ${settings.fontSize}px !important; line-height: ${settings.lineHeight} !important; font-weight: ${settings.fontBold ? 700 : 400} !important; text-align: ${settings.justify ? 'justify' : 'start'} !important; hyphens: ${settings.hyphenate ? 'auto' : 'manual'} !important; }`);
          el.addEventListener('load', event => {
            const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail;
            currentDoc.current = doc;
            changeQuote(null);
            doc.addEventListener('selectionchange', () => {
              if (currentDoc.current !== doc || el.isFixedLayout) return;
              const selected = doc.getSelection();
              const text = selected?.toString().trim();
              if (!selected?.rangeCount || selected.isCollapsed || !text) return;
              try {
                changeQuote({ cfi: el.getCFI(index, selected.getRangeAt(0)), text, chapter: chapter.current });
              } catch { changeQuote(null); }
            }, { signal });
            doc.addEventListener('pointerdown', (event) => {
              interact.current();
              if (currentDoc.current === doc) changeQuote(null);
              if (autoHideRef.current && !el.isFixedLayout && !doc.getSelection()?.toString().trim()) {
                const docWidth = doc.documentElement.clientWidth || 1;
                const ratio = event.clientX / docWidth;
                if (ratio >= 0.28 && ratio <= 0.72) setChromeVisible(v => !v);
              }
            }, { signal });
            doc.addEventListener('wheel', () => interact.current(), { signal, passive: true });
            doc.addEventListener('touchmove', () => interact.current(), { signal, passive: true });
            doc.addEventListener('keydown', event => { interact.current(); shortcut.current(event); }, { signal });
          }, { signal });
          el.addEventListener('external-link', event => event.preventDefault(), { signal });
          el.addEventListener('draw-annotation', event => {
            const { draw, annotation, doc, range } = (event as CustomEvent<{ draw: (fn: Draw, options: Parameters<Draw>[1]) => void; annotation: TextMark & { type?: Annotation['type'] }; doc?: Document; range?: Range }>).detail;
            const node = range?.startContainer;
            const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
            const writingMode = element && doc?.defaultView?.getComputedStyle(element).writingMode || undefined;
            draw(annotation.type === 'highlight' && !eink ? Overlayer.highlight : Overlayer.underline,
              { color: eink ? '#111' : markInk(annotation.color, dark), writingMode, width: 2 });
          }, { signal });
          const redraw = ({ detail }: Event & { detail?: { index: number } }) => {
            if (!detail) return;
            for (const mark of marks.current) {
              if (mark.type === 'note' || !mark.cfi || el.resolveNavigation(mark.cfi)?.index !== detail.index) continue;
              void el.addAnnotation({ ...mark, value: mark.cfi }).catch(() => undefined);
            }
          };
          el.addEventListener('create-overlay', redraw, { signal });
          el.addEventListener('relocate', event => {
            const { fraction, cfi, section, tocItem } = (event as CustomEvent<{ fraction?: number; cfi?: string; section?: { current: number; total: number }; tocItem?: TocItem }>).detail;
            chapter.current = tocItem?.label ?? '';
            setCurrentHref(tocItem?.href ?? '');
            persist(fraction ?? (section ? section.current / Math.max(section.total, 1) : 0), cfi, section?.current);
          }, { signal });
          await el.init({ lastLocation: saved?.cfi, showTextStart: true });
          const jumpTo = initialAnchor.current;
          if (jumpTo?.cfi) await el.goTo(jumpTo.cfi).catch(() => setError('无法跳转到标注位置'));
          else if (jumpTo?.fraction != null) await el.goToFraction(jumpTo.fraction).catch(() => setError('无法跳转到标注位置'));
        }
        if (!signal.aborted) setReady(true);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : '无法打开书籍');
      }
    })();
    return () => {
      controller.abort();
      if (view.current) disposeView(view.current);
      clearMarks();
      CSS.highlights?.delete('iread-match');
      view.current = null;
      currentDoc.current = null;
      textView.current = null;
      container.replaceChildren();
    };
  }, [book, settings, interact]);
  const close = async () => {
    const pre = textView.current;
    if (pre) {
      const fraction = Math.max(0, Math.min(1, pre.scrollTop / Math.max(1, pre.scrollHeight - pre.clientHeight)));
      // The last scroll event can still be queued when the user taps Back.
      if (Math.abs(fraction - progress) > 0.00001) {
        pending.current = pending.current.then(() => saveProgress(book.id, { fraction, percent: fraction }));
      }
    }
    try { await pending.current; }
    catch { pending.current = Promise.resolve(); setError('无法完整保存进度，请再次返回书架'); return; }
    try { await clock.finish(); } catch { setError('无法完整保存阅读记录，请再次返回书架'); return; }
    onClose();
  };
  const bookmark = async () => { const bm = await addBookmark({ bookId: book.id, cfi: location.current, fraction: progress, text: `阅读进度 ${(progress * 100).toFixed(0)}%` }); setBookmarks(v => [...v, bm]); };
  const saveMark = async (type: 'underline' | 'note') => {
    const selected = selection.current;
    const note = noteText.trim();
    if (saving || (type === 'underline' && !selected) || (type === 'note' && !note)) return;
    setSaving(true);
    try {
      const cfi = selected?.cfi ?? location.current;
      const existing = selected && marks.current.find(mark => mark.cfi === cfi && mark.type !== 'note');
      const value = { bookId: book.id, type: selected ? 'underline' as const : 'note' as const, cfi,
        text: selected?.text ?? note, note: note || (existing || undefined)?.note, color: inkColor,
        chapter: selected?.chapter ?? chapter.current, percent: progress };
      let mark: Annotation;
      if (existing) {
        await updateAnnotation(existing.id, value);
        mark = { ...existing, ...value };
      } else mark = await addAnnotation(value);
      marks.current = [...marks.current.filter(item => item.id !== mark.id), mark];
      setAnnotations(marks.current);
      setNoteText('');
      changeQuote(null);
      currentDoc.current?.getSelection()?.removeAllRanges();
      if (textView.current) {
        document.getSelection()?.removeAllRanges();
        paintMarks(textView.current, marks.current);
      }
      if (mark.type !== 'note') await view.current?.addAnnotation({ ...mark, value: mark.cfi });
    } catch { setError('无法保存或显示标注'); }
    finally { setSaving(false); }
  };
  const removeMark = async (mark: Annotation) => {
    try {
      await deleteAnnotation(mark.id);
      marks.current = marks.current.filter(item => item.id !== mark.id);
      setAnnotations(marks.current);
      if (textView.current) {
        CSS.highlights?.delete('iread-match');
        paintMarks(textView.current, marks.current);
      }
      if (mark.type !== 'note' && mark.cfi) await view.current?.deleteAnnotation({ ...mark, value: mark.cfi });
    } catch { setError('无法删除标注'); }
  };
  const jump = (target: string) => {
    changeQuote(null);
    if (target.startsWith('txt:')) {
      const pre = textView.current;
      if (!pre) return;
      const offset = Number(target.slice(4));
      const total = Math.max(1, pre.textContent?.length ?? 1);
      pre.scrollTop = (offset / total) * (pre.scrollHeight - pre.clientHeight);
      return;
    }
    return view.current?.goTo(target)?.catch(() => setError('无法跳转到此位置'));
  };
  const einkTurns = useRef(0);
  const flash = () => {
    if (!(settings.eink || settings.theme === 'eink') || settings.einkRefreshEvery <= 0) return;
    const el = document.createElement('div');
    el.className = 'eink-flash';
    document.body.appendChild(el);
    window.setTimeout(() => el.remove(), 140);
  };
  const nav = (dir: 'prev' | 'next') => {
    changeQuote(null);
    const pre = textView.current;
    if (pre) pre.scrollTop += (dir === 'prev' ? -1 : 1) * pre.clientHeight * 0.9;
    else void view.current?.[dir]().catch(() => setError('无法翻页'));
    if (settings.eink || settings.theme === 'eink') {
      einkTurns.current += 1;
      if (settings.einkRefreshEvery > 0 && einkTurns.current % settings.einkRefreshEvery === 0) flash();
    }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!ready || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'Escape') { setShowContents(false); setShowTools(false); changeQuote(null); return; }
      const target = event.target as HTMLElement | null;
      if (showTools || showContents || target?.isContentEditable || target?.closest?.('textarea,input,select')) return;
      const previous = ['ArrowLeft', 'PageUp'].includes(event.key);
      if (!previous && !['ArrowRight', 'PageDown'].includes(event.key)) return;
      event.preventDefault();
      nav(previous ? 'prev' : 'next');
    };
    shortcut.current = key;
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [ready, showTools, showContents]);
  return <div className={`reader-shell theme-${settings.theme}${settings.eink ? ' eink' : ''}${immersive ? ' immersive' : ''}`}>
    {immersive && <button className="reader-reveal" onClick={() => setChromeVisible(true)} aria-label="显示工具栏">☰</button>}
    <header className="reader-bar" hidden={immersive}><button className="icon-button" onClick={() => void close()} aria-label="返回书架">←</button><div className="reader-title"><strong>{book.title}</strong><span>{formatLabel[book.format] || book.format.toUpperCase()}</span></div><div className="reader-progress">{Math.round(progress * 100)}%</div><button className="icon-button" disabled={!ready} onClick={() => nav('prev')} aria-label="上一页">‹</button><button className="icon-button" disabled={!ready} onClick={() => nav('next')} aria-label="下一页">›</button>{toc.length > 0 && <button className="icon-button" disabled={!ready} aria-expanded={showContents} onClick={() => { setShowContents(v => !v); setShowTools(false); }}>目录</button>}<button className="icon-button" disabled={!ready} onClick={() => void toggleFullscreen()} aria-label={fullscreenActive ? '退出全屏' : '全屏阅读'}>{fullscreenActive ? '⤡' : '⤢'}</button><button className="icon-button" disabled={!ready} aria-expanded={showTools} onClick={() => { setShowTools(v => !v); setShowContents(false); }} aria-label="阅读工具">☰</button></header>
    <div className="reader-body"><div ref={host} className="reader-canvas" />
      {(!ready || error) && <div className="reader-loading" role={error ? 'alert' : 'status'}>{error || '正在加载书籍…'}</div>}
      {ready && quote && !showTools && !showContents && <div className="reader-selection" role="group" aria-label="选中文本操作"><InkPicker value={inkColor} onChange={setInkColor} /><button disabled={saving} onClick={() => void saveMark('underline')}>划线</button><button onClick={() => setShowTools(true)}>写笔记</button><button onClick={() => changeQuote(null)}>取消</button></div>}
      {showContents && <aside className="reader-tools" aria-label="书籍目录"><h3>目录</h3><Contents items={toc} current={currentHref} jump={href => { void jump(href); setShowContents(false); }} /></aside>}
      {showTools && <aside className="reader-tools" aria-label="阅读工具面板"><h3>阅读工具</h3>
        {!view.current?.isFixedLayout && <BookSearch pre={textView.current} view={view.current} jump={anchor => {
          setShowTools(false);
          changeQuote(null);
          if (textView.current) revealText(textView.current, anchor);
          else void jump(anchor);
        }} />}
        <button onClick={() => void bookmark()}>添加书签</button>{quote && <blockquote className="reader-quote">{quote.text}</blockquote>}<label>写下此刻的想法<textarea value={noteText} onChange={e => setNoteText(e.target.value)} placeholder="这段内容让我想到…" /></label>{quote && <InkPicker value={inkColor} onChange={setInkColor} />}{quote && <button disabled={saving} onClick={() => void saveMark('underline')}>划线</button>}<button className="secondary" disabled={!noteText.trim() || saving} onClick={() => void saveMark('note')}>保存笔记</button><h4>书签 · {bookmarks.length}</h4>{[...bookmarks].reverse().map(b => <article key={b.id} className="tool-item reader-mark"><button disabled={!b.cfi && book.format !== 'txt'} onClick={() => {
        setShowTools(false);
        const pre = textView.current;
        if (pre) { setShowTools(false); changeQuote(null); pre.scrollTop = b.fraction * (pre.scrollHeight - pre.clientHeight); }
        else if (b.cfi) void jump(b.cfi);
      }}>{b.text || `${Math.round(b.fraction * 100)}%`}</button>
        <button aria-label={`删除书签：${b.text}`} onClick={async () => {
          try { await deleteBookmark(b.id); setBookmarks(items => items.filter(x => x.id !== b.id)); }
          catch { setError('无法删除书签'); }
        }}>删除</button></article>)}<h4>标注 · {annotations.length}</h4>{[...annotations].reverse().map(a => <article className="tool-item reader-mark" key={a.id}>
        <button type="button" disabled={!a.cfi && book.format !== 'txt'} onClick={() => {
          const pre = textView.current;
          if (pre) { setShowTools(false); changeQuote(null); revealText(pre, a.cfi, a.percent); }
          else if (a.cfi) { setShowTools(false); void jump(a.cfi); }
        }}>{a.text}</button>
        {a.note && a.note !== a.text && <p>{a.note}</p>}
        <button type="button" onClick={() => void removeMark(a)} aria-label={`删除标注：${a.text}`}>删除</button>
      </article>)}</aside>}
    </div>
  </div>;
}

/** Color swatches for the next highlight / note; e-ink hides them because marks are forced to black. */
function InkPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  return <div className="ink-picker" role="group" aria-label="标注颜色">{MARK_COLORS.map(color =>
    <button key={color.id} type="button" className={markColor(value) === color.id ? 'ink-swatch active' : 'ink-swatch'}
      style={{ '--swatch': color.swatch } as CSSProperties} aria-label={color.label} title={color.label}
      aria-pressed={markColor(value) === color.id} onClick={() => onChange(color.id)} />)}</div>;
}
