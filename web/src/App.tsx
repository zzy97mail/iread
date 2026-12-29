import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, FormEvent } from 'react';
import { liveQuery } from 'dexie';
import { addAnnotation, addBookmark, clearAllLocalData, db, deleteAnnotation, deleteBook, deleteBookmark, deleteCollection, getProgress, getSettings, importBook, listCollections, listFonts, loadFontsAndCollections, mergeGuestIntoAccount, purgeBook, saveProgress, saveSettings, selectAccountDatabase, selectGuestDatabase, setBookCollection, setBookStatus, updateAnnotation, updateBookMeta, addCollection } from './lib/db';
import { useReadingClock } from './lib/useReadingClock';
import { ApiError, deleteAccount, deleteBlob, fetchMe, getToken, listSessions, login, logout, register, revokeOtherSessions, revokeSession, setToken, rememberAccount, offlineAccount, type SessionInfo } from './lib/api';
import { dismissConflict, fetchBookFile, fullResync, getSyncState, pendingChangeCount, pruneConflictRecords, resolveConflictKeepLocal, subscribeSync, startAutoSync, stopAutoSync, syncNow, type SyncConflict, type SyncState } from './lib/sync';
import type { Annotation, Book, Bookmark, Collection, FontEntry, PdfLocator, PdfRect, ReaderSettings, UserInfo } from './types';
import { decodeText, formatBytes, SUPPORTED_FORMATS } from './lib/util';
import { Admin, PasswordChange } from './Admin';
import { Stats } from './Stats';
import { BookSearch, type FixedSearchResult, type SearchHit, type SearchView } from './BookSearch';
import { clearMarks, markInk, paintMarks, revealText, selectedText } from './lib/textAnchors';
import { MARK_COLORS, markColor } from './lib/textAnchors';
import { ensureFontReady, ensureFontsLoaded, fontFaceCss, fontStack, isCustomFontFamily } from './lib/fonts';
import { Notes } from './Notes';
import { extractBookMetadata, shrinkCover } from './lib/metadata';
import { Settings } from './Settings';
import { parseTxtChapters, chapterAt } from './lib/txt';
import { Icon } from './Icon';
import { useDataTools } from './DataTools';
import { confirmDialog, promptDialog, DialogHost } from './Dialog';
import { Sheet, SheetSectionList, type SheetSection } from './Sheet';
import { ActionsMenu, useIsMobile } from './ActionsMenu';
import { shareCard } from './lib/shareCard';

type Page = 'shelf' | 'notes' | 'stats' | 'me' | 'settings' | 'admin';
const GUEST_FLAG = 'iread.guest';
type ImportItem = { id: string; name: string; file: File; status: 'queued' | 'importing' | 'done' | 'error'; error?: string };

const navItems = [
  { key: 'shelf', label: '书架', aria: '我的书架', icon: 'book' },
  { key: 'notes', label: '笔记', aria: '我的笔记', icon: 'notes' },
  { key: 'stats', label: '统计', aria: '阅读统计', icon: 'stats' },
  { key: 'me', label: '我的', aria: '我的', icon: 'user' },
] as const;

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
  const [reading, setReading] = useState<{ book: Book; settings: ReaderSettings; anchor?: { cfi?: string; fraction?: number; locator?: PdfLocator } } | null>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const savePageScroll = () => { scrollPositions.current[page] = window.scrollY; };
  const restorePageScroll = (delay = 0) => {
    const top = scrollPositions.current[page] ?? 0;
    requestAnimationFrame(() => window.scrollTo(0, top));
    if (delay) window.setTimeout(() => window.scrollTo(0, top), delay);
  };
  const goPage = (next: Page) => {
    if (next === page) { window.scrollTo({ top: 0 }); return; }
    savePageScroll();
    setPage(next);
  };
  useEffect(() => { restorePageScroll(100); }, [page]);
  useEffect(() => {
    const updated = () => setToast('新版本已就绪，刷新页面后生效');
    window.addEventListener('iread:updated', updated);
    return () => window.removeEventListener('iread:updated', updated);
  }, []);
  const [toast, setToast] = useState('');
  const [booting, setBooting] = useState(() => !!getToken());
  const [bootError, setBootError] = useState('');
  const [offline, setOffline] = useState(!navigator.onLine);
  const [syncState, setSyncState] = useState(getSyncState);
  const [changingPassword, setChangingPassword] = useState(false);
  const [guest, setGuest] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [importItems, setImportItems] = useState<ImportItem[]>([]);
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

  // A returning guest can reopen the local shelf without a network round trip.
  useEffect(() => {
    if (getToken() || localStorage.getItem(GUEST_FLAG) !== '1') return;
    selectGuestDatabase();
    setGuest(true);
    setBooting(true);
    let cancelled = false;
    void load().catch(err => {
      if (!cancelled) setBootError(err instanceof Error ? err.message : '无法加载本地书架');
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
  const deleteCurrentAccount = async () => {
    if (!user) return;
    const password = await promptDialog({
      title: '注销账号',
      message: `将永久删除账号「${user.username}」以及云端保存的全部书籍、笔记、进度与设置，无法恢复。请输入登录密码确认。`,
      inputType: 'password',
      placeholder: '登录密码',
      confirmText: '确认注销',
      danger: true,
    });
    if (!password) return;
    try {
      await deleteAccount(password);
      await clearAllLocalData().catch(() => undefined);
      setToken('');
      localStorage.removeItem(GUEST_FLAG);
      window.location.reload();
    } catch (error) {
      setToast(error instanceof Error ? error.message : '注销失败');
    }
  };
  const enterGuest = () => {
    localStorage.setItem(GUEST_FLAG, '1');
    selectGuestDatabase();
    setGuest(true);
    setAuthOpen(false);
    setBootError('');
    setBooting(true);
    void load().catch(err => setBootError(err instanceof Error ? err.message : '无法加载本地书架'))
      .finally(() => setBooting(false));
  };
  const finishAuth = async (token: string, account: UserInfo) => {
    if (guest) {
      await mergeGuestIntoAccount(account.id);
      localStorage.removeItem(GUEST_FLAG);
    }
    setToken(token);
    window.location.reload();
  };
  if (booting) return <main className="page-content" role="status">正在加载书架…</main>;
  if (bootError) return <main className="page-content"><p role="alert">{bootError}</p><button onClick={() => window.location.reload()}>重试</button><button onClick={resetSession}>返回登录</button></main>;
  if (!user && !guest) return <AuthScreen onAuthed={finishAuth} onGuest={enterGuest} />;
  if (guest && !user && authOpen) return <AuthScreen onAuthed={finishAuth} onGuest={() => setAuthOpen(false)} guest />;
  if (user && (user.mustChangePassword || changingPassword)) return <PasswordChange onDone={resetSession} onCancel={() => void signOut()} />;
  if (!settings) return null;
  if (reading) return <Reader {...reading} onClose={() => { setReading(null); void load(); restorePageScroll(120); }} />;
  const uiStyle = settings.uiFont && settings.uiFont !== 'default'
    ? ({ '--ui-font': fontStack(settings.uiFont) } as CSSProperties) : undefined;

  const handleImport = async (files: File[]) => {
    const supported = files.filter(file => {
      const ext = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
      return SUPPORTED_FORMATS.includes(ext);
    });
    if (!supported.length) {
      if (files.length) setToast('没有找到支持的书籍文件');
      return;
    }
    const items: ImportItem[] = supported.map((file, index) => ({
      id: `${Date.now()}-${index}-${file.name}`, name: file.name, file, status: 'queued',
    }));
    setImportItems(items);
    let count = 0, failure = '';
    for (let index = 0; index < items.length; index++) {
      const { file } = items[index];
      setImportItems(prev => prev.map((item, i) => i === index ? { ...item, status: 'importing' } : item));
      try {
        await importBook(file);
        count++;
        setImportItems(prev => prev.map((item, i) => i === index ? { ...item, status: 'done' } : item));
      } catch (err) {
        const message = err instanceof Error ? err.message : '无法保存文件';
        failure = message;
        setImportItems(prev => prev.map((item, i) => i === index ? { ...item, status: 'error', error: message } : item));
      }
    }
    await load();
    setToast(`已导入 ${count} 本书` + (failure ? `，${supported.length - count} 本失败：${failure}` : ''));
    setImportItems(prev => prev.filter(item => item.status === 'error'));
  };
  const retryImports = () => {
    const failed = importItems.filter(item => item.status === 'error');
    if (failed.length) void handleImport(failed.map(item => item.file));
  };
  const sync = async () => {
    if (!user) { setAuthOpen(true); return; }
    if (offline) {
      if (!navigator.onLine) return setToast('已离线，更改保留在本机，联网后自动同步');
      return reconnect();
    }
    const result = await syncNow({ why: 'manual' });
    setToast(result.lastError ?? (result.running ? '正在同步' : '同步完成'));
  };
  const activeNav = page === 'settings' || page === 'admin' ? 'me' : page;
  const syncLabel = guest ? '登录同步' : offline ? '离线 · 等待联网' : syncState.running ? '正在同步…' : syncState.lastError ? '重试同步' : '↻ 同步';
  return <div className={`app-shell theme-${settings.theme}`} style={uiStyle}>
    <header className="app-nav">
      <button type="button" className="brand" onClick={() => goPage('shelf')} aria-label="iRead 书架">
        <span className="brand-logo"><Icon name="book" size={18} /></span>
        <span className="brand-name">iRead</span>
      </button>
      <nav className="primary-nav" aria-label="主导航">
        {navItems.map(item => <button key={item.key} type="button" className={activeNav === item.key ? 'active' : ''}
          aria-label={item.aria} aria-current={activeNav === item.key ? 'page' : undefined} onClick={() => goPage(item.key)}>
          <Icon name={item.icon} size={19} /><span>{item.label}</span>
        </button>)}
      </nav>
      <div className="nav-actions">
        <button className="sync-button" disabled={syncState.running && !offline} onClick={() => void sync()}>
          {syncLabel}
        </button>
        <button type="button" className="avatar-button" aria-label="账户与设置" onClick={() => goPage('me')}>
          {user ? user.username.slice(0, 1).toUpperCase() : '本'}
        </button>
      </div>
    </header>
    <main className="main-area">
      {!offline && syncState.lastError && <p className="sync-error" role="alert">{syncState.lastError}</p>}
      {page === 'shelf' && <Shelf books={books} onImport={handleImport} onOpen={book => {
        if (!book.status || book.status === 'want') void setBookStatus(book.id, 'reading');
        savePageScroll();
        setReading({ book, settings });
      }} reload={load} notify={setToast} offline={offline} importItems={importItems} onRetryImports={retryImports} onDismissImports={() => setImportItems([])} />}
      {page === 'notes' && <Notes books={books} theme={settings.theme} onOpen={(bookId, anchor) => {
        const book = books.find(b => b.id === bookId);
        if (!book) return setToast('找不到这本书，可能已移出书架');
        if (book.source === 'server') return setToast('请先在书架下载这本书，再定位原文');
        if (!book.status || book.status === 'want') void setBookStatus(book.id, 'reading');
        savePageScroll();
        setReading({ book, settings, anchor });
      }} />}
      {page === 'stats' && <Stats books={books} />}
      {page === 'me' && <Account user={user} guest={guest} offline={offline} books={books} syncState={syncState} onSync={() => void sync()} onSettings={() => goPage('settings')}
        onAdmin={() => goPage('admin')} onChangePassword={() => setChangingPassword(true)} onSignOut={() => void signOut()} onLogin={() => setAuthOpen(true)}
        notify={setToast} onDeleteAccount={() => void deleteCurrentAccount()} />}
      {page === 'settings' && <>
        <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={() => goPage('me')}><Icon name="back" size={16} />返回我的</button></div>
        <Settings settings={settings} fonts={fonts} onSave={patch => { setSettings(prev => prev ? { ...prev, ...patch } : prev); void saveSettings(patch).catch(() => { setToast('设置保存失败'); void getSettings().then(setSettings); }); }}
          onFontsChanged={async () => { try { setFonts(await ensureFontsLoaded()); } catch { setToast('无法读取字体'); } }} notify={setToast} />
      </>}
      {page === 'admin' && user && user.isAdmin && !offline && <>
        <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={() => goPage('me')}><Icon name="back" size={16} />返回我的</button></div>
        <Admin user={user} />
      </>}
    </main>
    {toast && <div className="toast" role="status">{toast}</div>}
    <DialogHost />
  </div>;
}

function Shelf({ books, onImport, onOpen, reload, notify, offline, importItems, onRetryImports, onDismissImports }: {
  books: Book[]; onImport: (files: File[]) => void; onOpen: (book: Book) => void;
  reload: () => Promise<void>; notify: (message: string) => void; offline: boolean;
  importItems: ImportItem[]; onRetryImports: () => void; onDismissImports: () => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'reading' | 'finished' | 'local'>('all');
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<{ book: Book; title: string; author: string; cover?: string; tags: string } | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [collectionId, setCollectionId] = useState('all');
  const [tagFilter, setTagFilter] = useState('all');
  const [sort, setSort] = useState<'recent' | 'added' | 'title'>('recent');
  const [progressMap, setProgressMap] = useState<Record<string, number>>({});
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [cardMenu, setCardMenu] = useState<Book | null>(null);
  const [layout, setLayout] = useState<'two' | 'three' | 'compact'>(() => {
    try {
      const saved = localStorage.getItem('iread.shelfLayout');
      return saved === 'three' || saved === 'compact' ? saved : 'two';
    } catch { return 'two'; }
  });
  const mobile = useIsMobile();
  const changeLayout = (next: 'two' | 'three' | 'compact') => {
    setLayout(next);
    try { localStorage.setItem('iread.shelfLayout', next); } catch { /* localStorage may be unavailable */ }
  };
  useEffect(() => { void listCollections().then(setCollections).catch(() => setCollections([])); }, [books]);
  useEffect(() => {
    let cancelled = false;
    void db.progress.toArray().then(rows => {
      if (cancelled) return;
      const next: Record<string, number> = {};
      for (const row of rows) if (!row.deleted) next[row.bookId] = Math.max(0, Math.min(1, row.fraction || 0));
      setProgressMap(next);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [books]);
  const shown = books.filter(b => `${b.title} ${b.author}`.toLowerCase().includes(query.trim().toLowerCase()) &&
    (filter === 'all' || (filter === 'local' ? b.source === 'local' : b.status === filter)) &&
    (collectionId === 'all' || b.collectionId === collectionId) &&
    (tagFilter === 'all' || (b.tags ?? []).includes(tagFilter))).sort((a, b) => {
    if (sort === 'title') return a.title.localeCompare(b.title, 'zh-CN');
    if (sort === 'added') return (b.addedAt || 0) - (a.addedAt || 0);
    return (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0);
  });
  const allTags = [...new Set(books.flatMap(b => b.tags ?? []))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const continueBook = [...books].filter(b => b.source === 'local' && !b.deleted && b.lastOpenedAt)
    .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))[0];
  const continuePercent = continueBook ? Math.round((progressMap[continueBook.id] ?? 0) * 100) : 0;
  const saveMeta = async () => {
    if (!editing || !editing.title.trim()) return;
    try {
      const tags = [...new Set(editing.tags.split(/[,，\n]+/).map(tag => tag.trim()).filter(Boolean))];
      await updateBookMeta(editing.book.id, { title: editing.title.trim(), author: editing.author.trim() || '未知作者', tags, ...(editing.cover ? { cover: editing.cover } : {}) });
      setEditing(null); await reload(); notify('书籍信息已更新');
    } catch { notify('无法保存书籍信息'); }
  };
  const pullMeta = async (book: Book) => {
    const file = await db.files.get(book.id);
    if (!file) return notify('请先下载本机文件再提取元数据');
    try {
      const meta = await extractBookMetadata(new File([file.blob], file.name));
      setEditing(prev => ({ book, title: meta.title || book.title, author: meta.author || book.author,
        cover: meta.cover || book.cover, tags: prev?.tags ?? (book.tags ?? []).join('，') }));
      notify(meta.title || meta.author || meta.cover ? '已读取文件内嵌信息' : '文件中没有可用的标题、作者或封面，请手动填写');
    } catch { notify('无法读取文件元数据'); }
  };
  const newCollection = async () => {
    const name = await promptDialog({ title: '新建合集', placeholder: '合集名称，如：正在读', confirmText: '创建' });
    if (!name?.trim()) return;
    try { await addCollection(name.trim()); setCollections(await listCollections()); } catch { notify('无法创建合集'); }
  };
  const removeCollection = async () => {
    const id = collectionId;
    const col = collections.find(c => c.id === id);
    if (!col) return;
    if (!await confirmDialog({ title: '删除合集', message: `删除合集“${col.name}”后，其中的书籍仍保留在书架上。`, confirmText: '删除合集', danger: true })) return;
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
    if (!await confirmDialog({ title: '从书架移除', message: `《${book.title}》会从所有设备的书架移除，本机副本也会删除。`, confirmText: '移除', danger: true })) return;
    await deleteBook(book.id); await reload();
  };
  const purge = async (book: Book) => {
    if (!await confirmDialog({ title: '彻底删除书籍', message: `《${book.title}》的云端文件、标注、书签和阅读记录会一并删除，无法恢复。`, confirmText: '彻底删除', danger: true })) return;
    if (book.blobId) {
      if (offline) return notify('离线时无法删除云端文件，请联网后重试');
      try {
        await deleteBlob(book.blobId);
      } catch (error) {
        return notify(error instanceof Error ? `云端文件删除失败：${error.message}` : '云端文件删除失败');
      }
    }
    await purgeBook(book.id);
    setEditing(null);
    await reload();
    notify('已彻底删除');
  };
  const pickFolder = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      if (files.length) onImport(files);
      input.remove();
    });
    input.addEventListener('cancel', () => input.remove());
    document.body.appendChild(input);
    input.click();
  };
  const pickBooks = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = SUPPORTED_FORMATS.map(ext => '.' + ext).join(',');
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      if (files.length) onImport(files);
      input.remove();
    });
    input.addEventListener('cancel', () => input.remove());
    document.body.appendChild(input);
    input.click();
  };
  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  };
  const onDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    void filesFromDrop(event.dataTransfer).then(files => { if (files.length) onImport(files); });
  };
  const sortLabel = ({ recent: '最近阅读', added: '添加时间', title: '书名' } as const)[sort];
  const selectedCollection = collections.find(c => c.id === collectionId);
  const shelfSections: SheetSection[] = [
    {
      title: '导入',
      items: [
        { label: '导入书籍', hint: '从本机选择一个或多个电子书文件', icon: <Icon name="upload" size={18} />, onSelect: pickBooks },
        { label: '导入文件夹', hint: '扫描文件夹中的书籍文件', icon: <Icon name="download" size={18} />, onSelect: pickFolder },
      ],
    },
    {
      title: '整理',
      items: [
        { label: '新建合集', hint: '创建合集后可为书籍归属', icon: <Icon name="plus" size={18} />, onSelect: () => void newCollection() },
        ...(selectedCollection ? [{
          label: '删除合集', hint: `删除「${selectedCollection.name}」，书籍仍保留在书架上`,
          icon: <Icon name="trash" size={18} />, danger: true, onSelect: () => void removeCollection(),
        }] : []),
      ],
    },
  ];
  return <section className={`page-content shelf-page shelf-layout-${layout}${dragging ? ' is-dragging' : ''}`} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
    <div className="page-heading shelf-heading">
      <div>
        <h1>我的书架</h1>
        <p className="muted">共 {books.length} 本 · 本机可读 {books.filter(b => b.source === 'local').length} 本</p>
        {mobile && <button type="button" className="sort-pill" onClick={() => setMenuOpen(true)}>{sortLabel} ▾</button>}
      </div>
      {mobile ? <ActionsMenu label="书架操作" title="书架操作" open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetSectionList sections={shelfSections} onClose={() => setMenuOpen(false)} />
        <section className="sheet-section">
          <h3>排序</h3>
          <div className="sheet-segments" role="group" aria-label="排序方式">
            {([['recent', '最近阅读'], ['added', '添加时间'], ['title', '书名']] as const).map(([key, label]) =>
              <button key={key} type="button" aria-pressed={sort === key} className={sort === key ? 'active' : ''} onClick={() => { setSort(key); setMenuOpen(false); }}>{label}</button>)}
          </div>
        </section>
        <section className="sheet-section">
          <h3>显示</h3>
          <div className="sheet-segments" role="group" aria-label="书架布局">
            {([['two', '两列'], ['three', '三列'], ['compact', '紧凑']] as const).map(([key, label]) =>
              <button key={key} type="button" aria-pressed={layout === key} className={layout === key ? 'active' : ''} onClick={() => { changeLayout(key); setMenuOpen(false); }}>{label}</button>)}
          </div>
        </section>
      </ActionsMenu> : <div className="shelf-heading-actions">
        <select className="shelf-sort" aria-label="排序方式" value={sort} onChange={e => setSort(e.target.value as typeof sort)}>
          <option value="recent">最近阅读</option>
          <option value="added">添加时间</option>
          <option value="title">书名</option>
        </select>
        <button type="button" className="secondary folder-import" onClick={pickFolder}>导入文件夹</button>
        <label className="import-button"><Icon name="plus" size={16} />导入书籍<input type="file" multiple accept={SUPPORTED_FORMATS.map(ext => '.' + ext).join(',')} onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) onImport(files);
        }} /></label>
      </div>}
    </div>
    <div className="shelf-toolbar"><span className="shelf-search"><Icon name="search" size={18} /><input className="search" aria-label="搜索书名或作者" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索书名或作者…" /></span>
      <div className="filter-tabs">{([['all','全部'], ['reading','在读'], ['finished','已读'], ['local','本机']] as const).map(([k, label]) =>
        <button key={k} className={filter === k ? 'active' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}</button>)}</div>
      <select className="shelf-collection" aria-label="按合集筛选" value={collectionId} onChange={e => setCollectionId(e.target.value)}>
        <option value="all">全部合集</option>
        {collections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      {allTags.length > 0 && <select className="shelf-collection shelf-tag" aria-label="按标签筛选" value={tagFilter} onChange={e => setTagFilter(e.target.value)}>
        <option value="all">全部标签</option>
        {allTags.map(tag => <option key={tag} value={tag}>{tag}</option>)}
      </select>}
      {!mobile && <button className="tiny-button add-collection" onClick={() => void newCollection()}>新建合集</button>}
      {collectionId !== 'all' && <button className="tiny-button add-collection" aria-label="删除合集" onClick={() => void removeCollection()}>{mobile ? '删除' : '删除合集'}</button>}
    </div>
    {continueBook && <button type="button" className="continue-card" onClick={() => onOpen(continueBook)} aria-label={`继续阅读 ${continueBook.title}`}>
      <span className="continue-cover">{continueBook.cover ? <img src={continueBook.cover} alt="" /> : continueBook.title.slice(0, 1)}</span>
      <span className="continue-info">
        <span className="continue-label">继续阅读</span>
        <strong>{continueBook.title}</strong>
        <small>{continueBook.author || '未知作者'}{continuePercent > 0 ? ` · 已读 ${continuePercent}%` : ''}</small>
        <span className="continue-progress"><span style={{ width: `${Math.max(continuePercent, 2)}%` }} /></span>
      </span>
      <span className="continue-action">继续</span>
    </button>}
    {importItems.length > 0 && <div className="import-queue" role="status" aria-live="polite">
      <div className="import-queue-head"><strong>导入书籍</strong><button type="button" className="tiny-button" onClick={onDismissImports}>关闭</button></div>
      <ul>{importItems.map(item => <li key={item.id} className={`import-${item.status}`}>
        <span>{item.name}</span><small>{item.status === 'error' ? item.error : item.status === 'done' ? '已完成' : item.status === 'importing' ? '导入中…' : '等待中'}</small>
      </li>)}</ul>
      {importItems.some(item => item.status === 'error') && <button type="button" className="secondary" onClick={onRetryImports}>重试失败</button>}
    </div>}
    {editing && <div className="meta-editor" role="dialog" aria-label="编辑书籍信息">
      <label>书名<input aria-label="编辑书名" value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value })} /></label>
      <label>作者<input aria-label="编辑作者" value={editing.author} onChange={e => setEditing({ ...editing, author: e.target.value })} /></label>
      <label>标签<input aria-label="编辑标签" value={editing.tags} onChange={e => setEditing({ ...editing, tags: e.target.value })} placeholder="用逗号分隔，如：文学，已买" /></label>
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
        <button type="button" className="danger-link" onClick={() => void purge(editing.book)}>彻底删除</button>
      </div>
    </div>}
    {!shown.length ? <div className="empty-state"><h3>{books.length ? '没有符合条件的书' : '书架还是空的'}</h3><p>{books.length ? '试试其他书名或筛选条件。' : '支持 EPUB、PDF、TXT、MOBI、AZW3、FB2、CBZ，导入一本书开始阅读。'}</p></div> :
      <div className="book-grid">{shown.map(book => {
        const remote = book.source === 'server';
        return <article className="book-card" key={book.id}>
          <button className="cover" aria-label={`${remote ? '下载' : '阅读'}《${book.title}》`} disabled={remote && (offline || !!busy)} onClick={() => remote ? void download(book) : onOpen(book)}>
            {book.cover ? <img className="cover-image" src={book.cover} alt="" /> : <><span>{book.title.slice(0, 1)}</span><small>{formatLabel[book.format] || book.format.toUpperCase()}</small></>}
          </button>
          <div className="book-meta"><h3 title={book.title}>{book.title}</h3><p>{book.author}</p>
            {(book.tags?.length ?? 0) > 0 && <div className="book-tags">{book.tags!.slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}</div>}
            {remote ? <button className="download-book" disabled={offline || !!busy} onClick={() => void download(book)}>{busy === book.id ? '下载中…' : offline ? '未下载' : `下载 · ${formatBytes(book.size)}`}</button> :
              !mobile && <button className="tiny-button" onClick={async () => { await setBookStatus(book.id, book.status === 'finished' ? 'reading' : 'finished'); await reload(); }}>{book.status === 'finished' ? '标为在读' : '标为已读'}</button>}
            {mobile ? <button type="button" className="book-more" aria-label={`更多操作：${book.title}`} onClick={() => setCardMenu(book)}><Icon name="more" size={18} /></button> :
              <div className="book-foot"><span>{formatDate(book.lastOpenedAt)}</span><button disabled={!!busy} className="tiny-button" onClick={() => setEditing({ book, title: book.title, author: book.author, cover: book.cover, tags: (book.tags ?? []).join('，') })}>编辑</button><button disabled={!!busy} className="tiny-button" onClick={() => void remove(book)}>移除</button></div>}
          </div>
        </article>;
      })}</div>}
    {cardMenu && <Sheet title="书籍操作" onClose={() => setCardMenu(null)}>
      <p className="sheet-book-name">《{cardMenu.title}》</p>
      <SheetSectionList onClose={() => setCardMenu(null)} sections={[{
        title: '操作',
        items: [
          ...(cardMenu.source === 'server' ? [{
            label: '下载到本机', hint: offline ? '离线时不可用' : '下载后可在离线时阅读',
            icon: <Icon name="download" size={18} />, disabled: offline || !!busy, onSelect: () => void download(cardMenu),
          }] : []),
          {
            label: '编辑书籍信息', hint: '书名、作者、封面与标签', icon: <Icon name="edit" size={18} />,
            onSelect: () => setEditing({ book: cardMenu, title: cardMenu.title, author: cardMenu.author, cover: cardMenu.cover, tags: (cardMenu.tags ?? []).join('，') }),
          },
          {
            label: cardMenu.status === 'finished' ? '标为在读' : '标为已读', hint: '更新书架阅读状态', icon: <Icon name="check" size={18} />,
            onSelect: () => { void setBookStatus(cardMenu.id, cardMenu.status === 'finished' ? 'reading' : 'finished').then(reload); },
          },
          {
            label: '从书架移除', hint: '本机副本也会删除，云端文件需要彻底删除', icon: <Icon name="trash" size={18} />, danger: true,
            onSelect: () => void remove(cardMenu),
          },
        ],
      }]} />
    </Sheet>}
    {dragging && <div className="drop-overlay" aria-hidden="true"><div className="drop-card"><Icon name="download" size={30} /><strong>松开以导入书籍</strong><small>支持 EPUB、PDF、TXT、MOBI、AZW3、FB2、CBZ</small></div></div>}
  </section>;
}

const formatDate = (n?: number) => n ? new Date(n).toLocaleDateString('zh-CN') : '尚未阅读';
const formatLabel: Record<string, string> = { epub: 'EPUB', pdf: 'PDF', txt: 'TXT', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', fbz: 'FB2' };

async function filesFromDrop(data: DataTransfer): Promise<File[]> {
  const entries = Array.from(data.items ?? [])
    .map(item => (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.())
    .filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return Array.from(data.files ?? []);
  const files: File[] = [];
  const readEntry = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      await new Promise<void>(resolve => (entry as FileSystemFileEntry).file(
        file => { files.push(file); resolve(); },
        () => resolve(),
      ));
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>(resolve =>
          reader.readEntries(rows => resolve(rows), () => resolve([])));
        if (!batch.length) break;
        for (const child of batch) await readEntry(child);
      }
    }
  };
  for (const entry of entries) await readEntry(entry);
  return files;
}

function AuthScreen({ onAuthed, onGuest, guest = false }: {
  onAuthed: (token: string, user: UserInfo) => void | Promise<void>;
  onGuest?: () => void;
  guest?: boolean;
}) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { const result = mode === 'login' ? await login(username, password) : await register(username, password); await onAuthed(result.token, result.user); }
    catch (err) { setError(err instanceof Error ? err.message : '操作失败'); } finally { setBusy(false); }
  };
  return <div className="auth-shell"><div className="auth-card"><div className="brand-mark"><span className="brand-logo"><Icon name="book" size={20} /></span>iRead</div>
    <h1>{guest ? (mode === 'login' ? '登录并同步' : '创建账户并同步') : (mode === 'login' ? '欢迎回来' : '创建你的账户')}</h1>
    <p className="muted">{guest ? '登录后会把本地书籍、笔记和进度合并到账号，并同步到其他设备。' : '登录后同步你的书、笔记与阅读进度。'}</p>
    <form onSubmit={submit}><label>用户名<input value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required minLength={2} /></label><label>密码<input value={password} onChange={e => setPassword(e.target.value)} type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={6} /></label>{error && <div className="error-text" role="alert">{error}</div>}<button className="primary wide" disabled={busy}>{busy ? '请稍候…' : mode === 'login' ? '进入书架' : '注册并开始阅读'}</button></form>
    <button className="link-button" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }}>{mode === 'login' ? '还没有账户？立即注册' : '已有账户？返回登录'}</button>
    {onGuest && <button className="link-button" onClick={onGuest}>{guest ? '返回本地书架' : '先不登录，本地阅读'}</button>}</div></div>;
}

type AccountPanel = 'data' | 'security' | 'devices' | null;

function DeviceSessionsSheet({ onClose, notify }: { onClose: () => void; notify: (message: string) => void }) {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    try {
      const result = await listSessions();
      setSessions(result.sessions);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取设备列表');
    }
  };
  useEffect(() => { void refresh(); }, []);
  const revoke = async (session: SessionInfo) => {
    const ok = await confirmDialog({
      title: '撤销设备', message: `撤销「${session.name || '未知设备'}」的登录会话？该设备需要重新登录。`,
      confirmText: '撤销', danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const result = await revokeSession(session.deviceId);
      notify(`已撤销 ${result.revoked} 个会话`);
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : '无法撤销设备'); }
    finally { setBusy(false); }
  };
  const revokeOthers = async () => {
    const ok = await confirmDialog({
      title: '退出其他设备', message: '撤销除当前设备外的全部登录会话？其他设备需要重新登录。',
      confirmText: '全部退出', danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const result = await revokeOtherSessions();
      notify(`已退出 ${result.revoked} 个其他会话`);
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : '无法退出其他设备'); }
    finally { setBusy(false); }
  };
  const others = (sessions ?? []).filter(session => !session.current).length;
  return <Sheet title="设备与登录" onClose={onClose}>
    {error && <p className="error-text" role="alert">{error}</p>}
    {sessions === null ? <p className="muted" role="status">正在读取设备…</p> :
      !sessions.length ? <div className="empty-state"><h3>没有登录设备</h3><p>当前账号没有可管理的活动会话。</p></div> :
      <ul className="session-list">{sessions.map(session => <li key={session.deviceId || session.createdAt} className="session-item">
        <div className="session-info">
          <strong>{session.name || '未知设备'}{session.current && <span className="session-current">当前设备</span>}</strong>
          <small>{session.platform || 'web'} · 登录于 {new Date(session.createdAt).toLocaleString('zh-CN')}</small>
          {session.sessions > 1 && <small>{session.sessions} 个活动会话</small>}
        </div>
        {!session.current && <button type="button" className="secondary" disabled={busy} onClick={() => void revoke(session)}>撤销</button>}
      </li>)}</ul>}
    {others > 0 && <button type="button" className="secondary session-revoke-all" disabled={busy} onClick={() => void revokeOthers()}>退出其他设备</button>}
  </Sheet>;
}

function Account({ user, guest, offline, books, syncState, onSync, onSettings, onAdmin, onChangePassword, onSignOut, onLogin, notify, onDeleteAccount }: {
  user: UserInfo | null; guest: boolean; offline: boolean; books: Book[]; syncState: SyncState; onSync: () => void;
  onSettings: () => void; onAdmin: () => void; onChangePassword: () => void; onSignOut: () => void; onLogin: () => void;
  notify: (message: string) => void; onDeleteAccount: () => void;
}) {
  const [panel, setPanel] = useState<AccountPanel>(null);
  const { busy, exportData, restoreData, clearLocal } = useDataTools(notify);
  const closePanel = () => setPanel(null);

  const dataItems = [
    {
      label: '导出备份', hint: '把书籍、笔记、进度和设置打包成一个文件', icon: <Icon name="download" size={18} />,
      disabled: busy, keepOpen: true, onSelect: () => void exportData(),
    },
    {
      label: '恢复备份', hint: '从备份文件合并书籍和阅读数据', icon: <Icon name="upload" size={18} />,
      disabled: busy, keepOpen: true, onSelect: () => void restoreData(),
    },
    {
      label: '清除本机数据', hint: guest ? '删除这个浏览器里保存的全部书籍和本地缓存' : '删除本机缓存，云端已同步的数据会保留',
      icon: <Icon name="trash" size={18} />, danger: true, disabled: busy, keepOpen: true, onSelect: () => void clearLocal(),
    },
  ];

  const securityItems = [
    {
      label: '修改密码', hint: offline ? '离线时不可用' : '修改后所有设备需要重新登录', icon: <Icon name="lock" size={18} />,
      disabled: offline, onSelect: onChangePassword,
    },
    {
      label: '退出登录', hint: '退出当前账号，本机数据保留', icon: <Icon name="logout" size={18} />, onSelect: onSignOut,
    },
    {
      label: '注销账号', hint: '永久删除云端账号和全部数据，无法恢复', icon: <Icon name="trash" size={18} />, danger: true,
      keepOpen: true, onSelect: () => { closePanel(); onDeleteAccount(); },
    },
  ];

  return <section className="page-content account-page">
    <div className="page-heading"><div><h1>我的</h1><p className="muted">{guest ? '本地模式 · 数据只保存在此浏览器' : '管理账号与阅读设置'}</p></div></div>
    <div className="profile-card">
      <div className="avatar">{guest ? '本' : (user?.username.slice(0, 1).toUpperCase() ?? '?')}</div>
      <div className="profile-text">
        <strong>{guest ? '本地模式' : user?.username}</strong>
        <small>{guest ? '登录后可同步到其他设备' : (user?.isAdmin ? '管理员' : '读者')}</small>
      </div>
    </div>

    {guest ? <>
      <h2 className="section-label">账号</h2>
      <div className="account-list">
        <button type="button" className="account-row" aria-label="登录以同步" onClick={onLogin}>
          <span className="row-icon"><Icon name="user" size={18} /></span>
          <span className="row-text"><strong>登录以同步</strong><small>登录会把本地书、笔记和进度合并进账号</small></span>
          <span className="chevron"><Icon name="chevron" size={18} /></span>
        </button>
      </div>
    </> : null}

    <h2 className="section-label">设置与数据</h2>
    <div className="account-list">
      <button type="button" className="account-row" aria-label="阅读设置" onClick={onSettings}>
        <span className="row-icon"><Icon name="settings" size={18} /></span>
        <span className="row-text"><strong>阅读设置</strong><small>主题、字体、排版与墨水屏</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
      <button type="button" className="account-row" aria-label="数据与备份" onClick={() => setPanel('data')}>
        <span className="row-icon"><Icon name="download" size={18} /></span>
        <span className="row-text"><strong>数据与备份</strong><small>导出、恢复与清除本机数据</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
      {!guest && user?.isAdmin && !offline && <button type="button" className="account-row" aria-label="管理控制台" onClick={onAdmin}>
        <span className="row-icon"><Icon name="admin" size={18} /></span>
        <span className="row-text"><strong>管理控制台</strong><small>用户、设备、存储与日志</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>}
    </div>

    {!guest && user && <>
      <h2 className="section-label">账号与安全</h2>
      <div className="account-list">
        <button type="button" className="account-row" aria-label="账号与安全" onClick={() => setPanel('security')}>
          <span className="row-icon"><Icon name="lock" size={18} /></span>
          <span className="row-text"><strong>账号与安全</strong><small>修改密码、退出登录、注销账号</small></span>
          <span className="chevron"><Icon name="chevron" size={18} /></span>
        </button>
        <button type="button" className="account-row" aria-label="设备与登录" disabled={offline} onClick={() => setPanel('devices')}>
          <span className="row-icon"><Icon name="devices" size={18} /></span>
          <span className="row-text"><strong>设备与登录</strong><small>{offline ? '离线时不可用' : '查看并撤销其他设备的登录会话'}</small></span>
          <span className="chevron"><Icon name="chevron" size={18} /></span>
        </button>
      </div>
      <SyncCenter state={syncState} offline={offline} books={books} onSync={onSync} />
    </>}

    {panel === 'data' && <Sheet title="数据与备份" onClose={closePanel}>
      <SheetSectionList sections={[{ title: '本机与备份', items: dataItems }]} onClose={closePanel} />
    </Sheet>}
    {panel === 'security' && <Sheet title="账号与安全" onClose={closePanel}>
      <SheetSectionList sections={[{ title: `账号：${user?.username ?? ''}`, items: securityItems }]} onClose={closePanel} />
    </Sheet>}
    {panel === 'devices' && <DeviceSessionsSheet onClose={closePanel} notify={notify} />}
  </section>;
}

const CONFLICT_KIND_LABELS: Record<string, string> = {
  bookshelf: '书籍', annotation: '标注', bookmark: '书签', progress: '阅读进度',
  session: '阅读记录', collection: '合集', font: '字体', setting: '设置',
};

function conflictPreview(data: unknown, deleted?: boolean) {
  if (deleted) return '已删除';
  if (!data || typeof data !== 'object') return '无内容';
  const record = data as Record<string, unknown>;
  const text = record.title ?? record.text ?? record.note ?? record.name ?? record.cfi ?? record.family;
  if (typeof text === 'string' && text) return text.length > 48 ? `${text.slice(0, 48)}…` : text;
  return JSON.stringify(record).slice(0, 48);
}

function SyncCenter({ state, offline, books, onSync }: { state: SyncState; offline: boolean; books: Book[]; onSync: () => void }) {
  const [conflicts, setConflicts] = useState<SyncConflict[]>([]);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<number | null>(null);
  const [syncCursor, setSyncCursor] = useState<number | null>(null);
  const [cacheState, setCacheState] = useState('正在检查离线缓存…');
  useEffect(() => {
    const sub = liveQuery(async () => {
      const rows = await db.meta.filter(row => row.key.startsWith('conflict:')).toArray();
      const out: SyncConflict[] = [];
      for (const row of rows) {
        try { out.push(JSON.parse(row.value) as SyncConflict); } catch { /* ignore a malformed conflict */ }
      }
      return out.sort((a, b) => b.at - a.at);
    }).subscribe({ next: setConflicts, error: () => undefined });
    return () => sub.unsubscribe();
  }, []);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void pendingChangeCount().then(count => { if (!cancelled) setPending(count); }).catch(() => undefined);
      void db.meta.get('sync:cursor').then(row => { if (!cancelled) setSyncCursor(row ? Number(row.value) || 0 : 0); }).catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [state.lastSyncedAt, state.running, books.length]);
  useEffect(() => {
    if (!('caches' in window)) { setCacheState('浏览器不支持离线缓存查询'); return; }
    let cancelled = false;
    void caches.keys().then(keys => {
      if (!cancelled) setCacheState(keys.some(key => key.startsWith('iread-web-')) ? '离线应用外壳已缓存' : '离线外壳尚未缓存');
    }).catch(() => { if (!cancelled) setCacheState('无法读取离线缓存'); });
    return () => { cancelled = true; };
  }, [state.running]);
  const keepLocal = async (conflict: SyncConflict) => {
    try {
      await resolveConflictKeepLocal(conflict);
      setNotice('已保留本地版本，正在重新同步');
      onSync();
    } catch { setNotice('保留本地版本失败'); }
  };
  const useCloud = async (conflict: SyncConflict) => {
    try { await dismissConflict(conflict); setNotice('已采用云端版本'); }
    catch { setNotice('操作失败，请重试'); }
  };
  return <section className="sync-card" aria-label="同步状态">
    <div className="sync-card-head">
      <strong>同步</strong>
      <button type="button" className="secondary" disabled={offline || state.running} onClick={onSync}>{state.running ? '同步中…' : '立即同步'}</button>
    </div>
    <p className="sync-line">{state.lastError ? `同步失败：${state.lastError}` : offline ? '离线中，联网后会自动同步' : state.lastSyncedAt ? `上次同步 ${new Date(state.lastSyncedAt).toLocaleString('zh-CN')}` : '尚未同步'}</p>
    <p className="sync-line sync-muted">待同步 {pending ?? '…'} 条 · 游标 {syncCursor ?? '…'} · 已下载 {books.filter(book => !book.deleted && book.source === 'local').length} 本 · {cacheState}</p>
    {state.rejected > 0 && <p className="sync-line sync-muted">最近一次同步收到 {state.rejected} 条服务器拒绝</p>}
    <div className="sync-actions">
      <button type="button" className="secondary" disabled={offline || state.running} onClick={() => void fullResync().then(result => {
        setNotice(result.lastError ? `全量同步失败：${result.lastError}` : '已重新全量同步');
      })}>重新全量同步</button>
      <button type="button" className="secondary" onClick={() => void pruneConflictRecords().then(removed => {
        setNotice(removed ? `已清理 ${removed} 条过期冲突` : '没有过期冲突');
      })}>清理过期冲突</button>
    </div>
    {conflicts.length > 0 && <div className="conflict-list">
      <h3>同步冲突 <small>{conflicts.length} 条</small></h3>
      {conflicts.map(conflict => <article className="conflict-item" key={`${conflict.kind}:${conflict.id}`}>
        <strong>{CONFLICT_KIND_LABELS[conflict.kind] ?? conflict.kind}{conflict.kind === 'bookshelf' ? `《${books.find(book => book.id === conflict.id)?.title ?? conflict.id}》` : ` · ${conflict.id}`}</strong>
        <div className="conflict-compare">
          <span><b>本地</b>{conflictPreview(conflict.local.data, conflict.local.deleted)}</span>
          <span><b>云端</b>{conflictPreview(conflict.server.data, conflict.server.deleted)}</span>
        </div>
        <div className="conflict-actions">
          <button type="button" className="secondary" onClick={() => void keepLocal(conflict)}>保留本地</button>
          <button type="button" className="secondary" onClick={() => void useCloud(conflict)}>采用云端</button>
        </div>
      </article>)}
    </div>}
    {notice && <p className="sync-line sync-muted" role="status">{notice}</p>}
  </section>;
}

type TocItem = { label: string; href?: string; subitems?: TocItem[] };
type TextMark = { value: string; color: string };
type Draw = (rects: DOMRectList, options?: { color?: string; writingMode?: string; width?: number }) => SVGElement;
type SelectionQuote = { cfi?: string; text: string; chapter?: string; locator?: PdfLocator };

function Contents({ items, current, jump }: { items: TocItem[]; current: string; jump: (href: string) => void }) {
  return <ul className="reader-toc">{items.map((item, i) => <li key={i}>
    {item.href ? <button type="button" onClick={() => jump(item.href!)} aria-current={current === item.href ? 'location' : undefined}>{item.label || '未命名章节'}</button> : <span>{item.label}</span>}
    {!!item.subitems?.length && <Contents items={item.subitems} current={current} jump={jump} />}
  </li>)}</ul>;
}

type FoliateView = HTMLElement & SearchView & {
  book: {
    toc?: TocItem[];
    destroy?(): void | Promise<void>;
    sections?: { load?(): Promise<{ src: string; onZoom(options: { doc: Document; scale: number }): unknown }> }[];
  };
  isFixedLayout: boolean;
  renderer: HTMLElement & { setStyles?(css: string): void; getContents?(): { doc?: Document; index?: number }[] };
  resolveNavigation(target: string): { index: number } | undefined;
  addAnnotation(mark: TextMark): Promise<unknown>;
  deleteAnnotation(mark: TextMark): Promise<unknown>;
  open(file: File): Promise<void>;
  init(options: { lastLocation?: string; showTextStart: boolean }): Promise<void>;
  goTo(target: string | number): Promise<unknown>;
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

/** Turn a fixed-layout selection into page-relative rects that survive zoom and reload. */
function pdfLocatorFromRange(doc: Document, range: Range, page: number): PdfLocator | null {
  const width = doc.documentElement.clientWidth || doc.body?.clientWidth || 1;
  const height = doc.documentElement.clientHeight || doc.body?.clientHeight || 1;
  const rects: PdfRect[] = [];
  for (const rect of Array.from(range.getClientRects())) {
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0.5 || rect.height <= 0.5) continue;
    rects.push({
      x: Math.max(0, rect.left / width), y: Math.max(0, rect.top / height),
      w: Math.min(1, rect.width / width), h: Math.min(1, rect.height / height),
    });
  }
  return rects.length ? { page, rects } : null;
}

function textRangeForOffsets(root: Node, start: number, end: number): Range | null {
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let position = 0;
  let startNode: Text | null = null;
  let endNode: Text | null = null;
  let startOffset = 0;
  let endOffset = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const length = node.nodeValue?.length ?? 0;
    const next = position + length;
    if (!startNode && start >= position && start < next) {
      startNode = node; startOffset = start - position;
    }
    if (startNode && end <= next) {
      endNode = node; endOffset = end - position;
      break;
    }
    position = next;
  }
  if (!startNode || !endNode) return null;
  const range = root.ownerDocument!.createRange();
  range.setStart(startNode, Math.max(0, Math.min(startOffset, startNode.length)));
  range.setEnd(endNode, Math.max(0, Math.min(endOffset, endNode.length)));
  return range;
}

/** Draw fixed-layout marks inside the page iframe; coordinates are percentages of the page viewport. */
function paintPdfMarks(doc: Document, annotations: Annotation[], dark: boolean, eink: boolean, search?: PdfLocator | null) {
  const page = Number(doc.documentElement.dataset.ireadPage ?? NaN);
  if (!Number.isFinite(page)) return;
  let layer = doc.getElementById('iread-pdf-marks');
  if (!layer) {
    layer = doc.createElement('div');
    layer.id = 'iread-pdf-marks';
    Object.assign(layer.style, {
      position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh',
      pointerEvents: 'none', zIndex: '5', overflow: 'hidden',
    });
    (doc.body ?? doc.documentElement).append(layer);
  }
  layer.replaceChildren();
  const addRects = (rects: PdfRect[], color: string, opacity: string) => {
    for (const rect of rects) {
      const box = doc.createElement('div');
      Object.assign(box.style, {
        position: 'absolute', left: `${rect.x * 100}%`, top: `${rect.y * 100}%`,
        width: `${rect.w * 100}%`, height: `${rect.h * 100}%`,
        background: color, opacity, borderRadius: '2px',
      });
      layer!.append(box);
    }
  };
  for (const mark of annotations) {
    const locator = mark.locator;
    if (mark.deleted || !locator || locator.page !== page || !locator.rects.length) continue;
    const color = eink ? '#111111' : markInk(mark.color, dark);
    addRects(locator.rects, color, eink ? '0.35' : '0.22');
  }
  if (search && search.page === page) addRects(search.rects, eink ? '#111111' : '#f2c94c', eink ? '0.35' : '0.42');
  if (!layer.childElementCount) layer.remove();
}

function Reader({ book, settings, onClose, anchor }: { book: Book; settings: ReaderSettings; onClose: () => void; anchor?: { cfi?: string; fraction?: number; locator?: PdfLocator } }) {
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
  const [chapterLabel, setChapterLabel] = useState('');
  const [sectionInfo, setSectionInfo] = useState<{ current: number; total: number } | null>(null);
  const [fixedLayout, setFixedLayout] = useState(false);
  const [quote, setQuote] = useState<SelectionQuote | null>(null);
  const [saving, setSaving] = useState(false);
  const [inkColor, setInkColor] = useState<string>('gold');
  const [speaking, setSpeaking] = useState(false);
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
  const scanned = useRef(0);
  const searchLocator = useRef<PdfLocator | null>(null);
  const refreshPdfMarks = (list = marks.current) => {
    const dark = settings.theme === 'night' || settings.theme === 'oled';
    const eink = settings.eink || settings.theme === 'eink';
    for (const content of view.current?.renderer.getContents?.() ?? []) {
      if (content.doc) paintPdfMarks(content.doc, list, dark, eink, searchLocator.current);
    }
  };
  const clock = useReadingClock(book.id, ready && !showTools && !showContents && !speaking, settings.idleTimeout, () => scanned.current);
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
          pre.style.setProperty('--reader-margin', `${settings.margin}px`);
          pre.style.hyphens = settings.hyphenate ? 'auto' : 'manual';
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
          const readerBg = dark ? '#181818' : eink ? '#ffffff' : settings.theme === 'sepia' ? '#f5eee2' : '#ffffff';
          const readerFg = dark ? '#e6e6e6' : settings.theme === 'sepia' ? '#3a3328' : '#1f1f1f';
          el.renderer.setStyles?.(`${faceCss} html, body { background: ${readerBg} !important; color: ${readerFg} !important; } body, p { font-family: ${fontStack(font)} !important; font-size: ${settings.fontSize}px !important; line-height: ${settings.lineHeight} !important; font-weight: ${settings.fontBold ? 700 : 400} !important; text-align: ${settings.justify ? 'justify' : 'start'} !important; hyphens: ${settings.hyphenate ? 'auto' : 'manual'} !important; text-indent: ${settings.indent ? '2em' : '0'} !important; }`);
          el.addEventListener('load', event => {
            const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail;
            currentDoc.current = doc;
            doc.documentElement.dataset.ireadPage = String(index);
            if (el.isFixedLayout) {
              setFixedLayout(true);
              paintPdfMarks(doc, marks.current, dark, eink, searchLocator.current);
            }
            changeQuote(null);
            doc.addEventListener('selectionchange', () => {
              if (currentDoc.current !== doc) currentDoc.current = doc;
              const selected = doc.getSelection();
              const text = selected?.toString().trim();
              if (!selected?.rangeCount || selected.isCollapsed || !text) return;
              try {
                const range = selected.getRangeAt(0);
                if (el.isFixedLayout) {
                  const locator = pdfLocatorFromRange(doc, range, index);
                  if (locator) changeQuote({ text, chapter: chapter.current, locator });
                } else {
                  changeQuote({ cfi: el.getCFI(index, range), text, chapter: chapter.current });
                }
              } catch { changeQuote(null); }
            }, { signal });
            doc.addEventListener('pointerdown', (event) => {
              currentDoc.current = doc;
              interact.current();
              changeQuote(null);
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
            setChapterLabel(tocItem?.label ?? '');
            setSectionInfo(section ? { current: section.current, total: section.total } : null);
            setCurrentHref(tocItem?.href ?? '');
            persist(fraction ?? (section ? section.current / Math.max(section.total, 1) : 0), cfi, section?.current);
          }, { signal });
          await el.init({ lastLocation: saved?.cfi, showTextStart: true });
          const jumpTo = initialAnchor.current;
          if (jumpTo?.locator) await el.goTo(jumpTo.locator.page).catch(() => setError('无法跳转到标注位置'));
          else if (jumpTo?.cfi) await el.goTo(jumpTo.cfi).catch(() => setError('无法跳转到标注位置'));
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
  const bookmark = async () => {
    const fixed = !!view.current?.isFixedLayout;
    const page = sectionInfo?.current ?? 0;
    const bm = await addBookmark({
      bookId: book.id, cfi: location.current, fraction: progress,
      text: fixed ? `第 ${page + 1} 页` : `阅读进度 ${(progress * 100).toFixed(0)}%`,
      ...(fixed ? { locator: { page, rects: [] } } : {}),
    });
    setBookmarks(v => [...v, bm]);
  };
  const stopTTS = () => {
    window.speechSynthesis?.cancel();
    setSpeaking(false);
  };
  const speakTTS = () => {
    if (!ttsSupported) return;
    const synth = window.speechSynthesis;
    let text = quote?.text.trim() ?? '';
    if (!text) {
      const pre = textView.current;
      if (pre) {
        const all = pre.textContent ?? '';
        const current = toc.find(item => item.href === currentHref);
        const index = current ? toc.indexOf(current) : -1;
        const next = index >= 0 && toc[index + 1]?.href?.startsWith('txt:') ? Number(toc[index + 1].href!.slice(4)) : all.length;
        const start = current?.href?.startsWith('txt:') ? Number(current.href.slice(4)) : 0;
        text = all.slice(start, next);
      } else {
        const docs = view.current?.renderer.getContents?.()?.map(content => content.doc).filter(Boolean) ?? [];
        text = docs.map(doc => doc!.body?.textContent ?? '').join('\n');
        if (!text.trim()) text = currentDoc.current?.body?.textContent ?? '';
      }
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    synth.cancel();
    const chunks = text.match(/[\s\S]{1,1600}/g) ?? [text];
    setSpeaking(true);
    for (const [index, chunk] of chunks.entries()) {
      const utterance = new SpeechSynthesisUtterance(chunk);
      utterance.lang = /[\u3400-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
      utterance.rate = 1;
      if (index === chunks.length - 1) {
        utterance.onend = () => setSpeaking(false);
        utterance.onerror = () => setSpeaking(false);
      }
      synth.speak(utterance);
    }
  };
  useEffect(() => () => window.speechSynthesis?.cancel(), []);
  useEffect(() => {
    const viewport = window.visualViewport;
    const update = () => {
      const bottom = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      document.documentElement.style.setProperty('--iread-vv-bottom', `${bottom}px`);
    };
    update();
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      document.documentElement.style.removeProperty('--iread-vv-bottom');
    };
  }, []);
  const saveMark = async (type: 'underline' | 'note') => {
    const selected = selection.current;
    const note = noteText.trim();
    if (saving || (type === 'underline' && !selected) || (type === 'note' && !note)) return;
    setSaving(true);
    try {
      const cfi = selected?.cfi ?? location.current;
      const fixed = !!view.current?.isFixedLayout;
      const locator = selected?.locator ?? (fixed ? { page: sectionInfo?.current ?? 0, rects: [] } : undefined);
      const existing = selected?.cfi ? marks.current.find(mark => mark.cfi === cfi && mark.type !== 'note') : undefined;
      const value = { bookId: book.id, type: selected ? 'underline' as const : 'note' as const, cfi,
        text: selected?.text ?? note, note: note || (existing || undefined)?.note, color: inkColor,
        chapter: selected?.chapter ?? chapter.current, percent: progress,
        ...(locator ? { locator } : {}) };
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
      if (fixed) refreshPdfMarks();
      else if (mark.type !== 'note' && mark.cfi) await view.current?.addAnnotation({ ...mark, value: mark.cfi });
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
      if (view.current?.isFixedLayout) refreshPdfMarks();
      else if (mark.type !== 'note' && mark.cfi) await view.current?.deleteAnnotation({ ...mark, value: mark.cfi });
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
    if (target.startsWith('pdf:')) {
      try {
        const locator = JSON.parse(target.slice(4)) as PdfLocator;
        if (!locator || !Array.isArray(locator.rects)) return;
        searchLocator.current = locator;
        return view.current?.goTo(locator.page)?.then(() => refreshPdfMarks()).catch(() => setError('无法跳转到此位置'));
      } catch { return; }
    }
    return view.current?.goTo(target)?.catch(() => setError('无法跳转到此位置'));
  };
  const shareAnnotation = async (mark: Annotation) => {
    const location = mark.locator ? `第 ${mark.locator.page + 1} 页` : mark.chapter || (mark.percent != null ? `${Math.round(mark.percent * 100)}%` : undefined);
    await shareCard({
      title: book.title, author: book.author, cover: book.cover, text: mark.text, note: mark.note,
      label: mark.type === 'note' ? '想法' : '书摘', location, date: mark.createdAt, color: mark.color,
    }, settings.theme);
  };
  const searchFixed = async (term: string, isCancelled: () => boolean, onProgress: (message: string) => void): Promise<FixedSearchResult> => {
    const sections = view.current?.book.sections ?? [];
    const hits: SearchHit[] = [];
    let skipped = 0;
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    for (let i = 0; i < sections.length; i++) {
      if (isCancelled()) return { hits, skipped };
      onProgress(`正在查找 ${i + 1} / ${sections.length}`);
      const section = sections[i];
      if (!section.load) { skipped++; continue; }
      let iframe: HTMLIFrameElement | null = null;
      try {
        const loaded = await section.load();
        if (isCancelled()) return { hits, skipped };
        iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-same-origin');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.tabIndex = -1;
        iframe.style.cssText = 'position:fixed;left:-10000px;top:0;border:0;opacity:0;pointer-events:none;';
        document.body.appendChild(iframe);
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('PDF 页面加载超时')), 15000);
          iframe!.addEventListener('load', () => { window.clearTimeout(timer); resolve(); }, { once: true });
          iframe!.src = loaded.src;
        });
        if (isCancelled()) return { hits, skipped };
        const doc = iframe.contentDocument;
        if (!doc) { skipped++; continue; }
        const meta = doc.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
        const width = /width\s*=\s*([\d.]+)/.exec(meta)?.[1];
        const height = /height\s*=\s*([\d.]+)/.exec(meta)?.[1];
        if (width && height) { iframe.style.width = `${width}px`; iframe.style.height = `${height}px`; }
        await loaded.onZoom({ doc, scale: 1 });
        if (isCancelled()) return { hits, skipped };
        const root = doc.querySelector('.textLayer') ?? doc.body;
        const text = root?.textContent ?? '';
        if (!text.trim()) { skipped++; continue; }
        for (const match of text.matchAll(pattern)) {
          const start = match.index ?? 0;
          const end = start + match[0].length;
          const range = textRangeForOffsets(root!, start, end);
          const locator = range ? pdfLocatorFromRange(doc, range, i) : null;
          if (!locator) continue;
          hits.push({
            anchor: `pdf:${JSON.stringify(locator)}`,
            before: text.slice(Math.max(0, start - 26), start).replace(/\s+/g, ' ').trimStart(),
            match: match[0],
            after: text.slice(end, end + 26).replace(/\s+/g, ' ').trimEnd(),
          });
          if (hits.length >= 100) break;
        }
        if (hits.length >= 100) break;
      } catch { skipped++; }
      finally { iframe?.remove(); }
    }
    return { hits, skipped };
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
    {immersive && <button type="button" className="reader-reveal" onClick={() => setChromeVisible(true)} aria-label="显示工具栏"><Icon name="more" size={20} /></button>}
    <header className="reader-bar" hidden={immersive}>
      <button className="icon-button" onClick={() => void close()} aria-label="返回书架"><Icon name="back" size={22} /></button>
      <div className="reader-title"><strong>{book.title}</strong><span>{fixedLayout ? (sectionInfo ? `第 ${sectionInfo.current + 1} 页` : formatLabel[book.format] || book.format.toUpperCase()) : (chapterLabel || formatLabel[book.format] || book.format.toUpperCase())}</span></div>
      <div className="reader-bar-actions">
        {speaking && <button type="button" className="tts-stop" onClick={stopTTS}>停止朗读</button>}
        <span className="reader-progress">{Math.round(progress * 100)}%</span>
        <button className="icon-button" disabled={!ready} onClick={() => nav('prev')} aria-label="上一页"><Icon name="chevronLeft" size={20} /></button>
        <button className="icon-button" disabled={!ready} onClick={() => nav('next')} aria-label="下一页"><Icon name="chevronRight" size={20} /></button>
        {toc.length > 0 && <button className="icon-button" disabled={!ready} aria-label="目录" aria-expanded={showContents} onClick={() => { setShowContents(v => !v); setShowTools(false); }}><Icon name="list" size={20} /></button>}
        <button className="icon-button" disabled={!ready} onClick={() => void toggleFullscreen()} aria-label={fullscreenActive ? '退出全屏' : '全屏阅读'}><Icon name={fullscreenActive ? 'collapse' : 'expand'} size={20} /></button>
        <button className="icon-button" disabled={!ready} aria-label="阅读工具" aria-expanded={showTools} onClick={() => { setShowTools(v => !v); setShowContents(false); }}><Icon name="more" size={20} /></button>
      </div>
    </header>
    <div className="reader-body"><div ref={host} className="reader-canvas" />
      {(!ready || error) && <div className="reader-loading" role={error ? 'alert' : 'status'}>{error || '正在加载书籍…'}</div>}
      {ready && quote && !showTools && !showContents && <div className="reader-selection" role="group" aria-label="选中文本操作"><InkPicker value={inkColor} onChange={setInkColor} /><button disabled={saving} onClick={() => void saveMark('underline')}>划线</button><button onClick={() => setShowTools(true)}>写笔记</button>{ttsSupported && <button onClick={() => speaking ? stopTTS() : speakTTS()}>{speaking ? '停止朗读' : '朗读'}</button>}<button onClick={() => changeQuote(null)}>取消</button></div>}
      {showContents && <aside className="reader-tools reader-sheet" aria-label="书籍目录"><span className="sheet-handle" aria-hidden="true" /><h3>目录</h3><Contents items={toc} current={currentHref} jump={href => { void jump(href); setShowContents(false); }} /></aside>}
      {showTools && <aside className="reader-tools reader-sheet" aria-label="阅读工具面板"><span className="sheet-handle" aria-hidden="true" /><h3>阅读工具</h3>
        <BookSearch pre={textView.current} view={view.current?.isFixedLayout ? null : view.current}
          search={view.current?.isFixedLayout ? searchFixed : undefined}
          jump={anchor => {
            setShowTools(false);
            changeQuote(null);
            if (textView.current) revealText(textView.current, anchor);
            else void jump(anchor);
          }} />
        <button type="button" disabled={!ttsSupported} onClick={() => speaking ? stopTTS() : speakTTS()}>{speaking ? '停止朗读' : quote ? '朗读选中文字' : '朗读本章'}</button>
        {!ttsSupported && <small className="muted">当前浏览器不支持系统朗读。</small>}
        <button onClick={() => void bookmark()}>添加书签</button>{quote && <blockquote className="reader-quote">{quote.text}</blockquote>}<label>写下此刻的想法<textarea value={noteText} onChange={e => setNoteText(e.target.value)} placeholder="这段内容让我想到…" /></label>{quote && <InkPicker value={inkColor} onChange={setInkColor} />}{quote && <button disabled={saving} onClick={() => void saveMark('underline')}>划线</button>}<button className="secondary" disabled={!noteText.trim() || saving} onClick={() => void saveMark('note')}>保存笔记</button><h4>书签 · {bookmarks.length}</h4>{[...bookmarks].reverse().map(b => <article key={b.id} className="tool-item reader-mark"><button disabled={!b.cfi && !b.locator && book.format !== 'txt'} onClick={() => {
        setShowTools(false);
        const pre = textView.current;
        if (pre) { setShowTools(false); changeQuote(null); pre.scrollTop = b.fraction * (pre.scrollHeight - pre.clientHeight); }
        else if (b.locator) { changeQuote(null); void view.current?.goTo(b.locator.page).catch(() => setError('无法跳转到书签')); }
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
        <button type="button" onClick={() => void shareAnnotation(a)} aria-label={`生成分享卡片：${a.text}`}>分享</button>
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
