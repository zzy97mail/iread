import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { RemoteRangeFile } from './lib/remoteFile';
import { liveQuery } from 'dexie';
import { addAnnotation, addBookmark, backfillBookInfo, cacheLocalSettings, clearAllLocalData, db, deleteAnnotation, deleteBookmark, deleteCollection, exitReread, finishReread, getChapterIndex, getProgress, getSettings, importBook, listCollections, listFonts, loadFontsAndCollections, mergeGuestIntoAccount, purgeBook, removeLocalBookFile, renameCollection, saveChapterIndex, saveProgress, saveSettings, selectAccountDatabase, selectGuestDatabase, setBookCollection, setBookStatus, startReread, updateAnnotation, updateBookMeta, addCollection } from './lib/db';
import { useReadingClock } from './lib/useReadingClock';
import { isPlausibleReadingSpeed } from './lib/readingSpeed';
import { ApiError, bootAccount, deleteAccount, deleteBlob, fetchMe, getToken, listSessions, login, logout, register, revokeOtherSessions, revokeSession, setToken, rememberAccount, offlineAccount, type SessionInfo } from './lib/api';
import { cancelUpload, dismissConflict, fetchBookFile, fetchBookSource, fullResync, getSyncState, pendingChangeCount, pruneConflictRecords, resolveConflictKeepLocal, subscribeSync, startAutoSync, stopAutoSync, syncNow, type SyncConflict, type SyncState } from './lib/sync';
import type { Annotation, Book, BookChapterIndex, Bookmark, Collection, FontEntry, PageChromeToken, PdfLocator, PdfRect, ReaderSettings, ShelfMixedItem, UserInfo } from './types';
import { countChineseChars, decodeText, formatBytes, formatCount, SUPPORTED_FORMATS } from './lib/util';
import { Admin, PasswordChange } from './Admin';
import { AboutSheet } from './About';
import { Stats } from './Stats';
import { Home } from './Home';
import { BookOpenOverlay, type BookOpenOrigin } from './BookOpenOverlay';
import { computeBookOpenLayout } from './bookOpenGeometry';
import { BookSearch, type FixedSearchResult, type SearchHit, type SearchView } from './BookSearch';
import { clearMarks, markInk, paintMarks, revealText, selectedText, textAnchor } from './lib/textAnchors';
import { MARK_COLORS, markColor } from './lib/textAnchors';
import { ensureFontReady, loadFontMetadata, fontFaceCss, fontStack, isCustomFontFamily } from './lib/fonts';
import { Notes } from './Notes';
import { perfMark } from './lib/perf';
import { extractBookMetadata, shrinkCover } from './lib/metadata';
import { Settings, type SettingsSection } from './Settings';
import { StorageSettings } from './StorageSettings';
import { parseTxtChapters, chapterAt } from './lib/txt';
import { CHAPTER_INDEX_VERSION, countDocumentChars, flattenToc, makeSectionChapterIndex, makeTxtChapterIndex } from './lib/chapterIndex';
import { Icon } from './Icon';
import { useDataTools } from './DataTools';
import { chooseDialog, confirmDialog, confirmDialogChoice, promptDialog, DialogHost } from './Dialog';
import { Sheet, SheetSectionList, type SheetSection } from './Sheet';
import { ActionsMenu } from './ActionsMenu';
import { shareCard } from './lib/shareCard';
import { PageChromeSettings } from './PageChromeSettings';
import { CustomSelect } from './CustomSelect';
import { BigRange } from './BigRange';
import { paintPageChromeSlot, pageChromeConfigured, pageChromeMargin, pageChromeSectionConfigured, pageChromeSnapshot, type PageChromeSnapshot } from './lib/pageChrome';
import { applyUpdate, useUpdateState } from './lib/update';
import { applyAuthStatusBarColor, applyReaderStatusBarColor, applyShellStatusBarColor } from './lib/themeColor';

type MarginalDetail = { heads?: HTMLElement[]; feet?: HTMLElement[] };
type MarginalRenderer = {
  heads?: HTMLElement[];
  feet?: HTMLElement[];
  setMarginalRenderer?: (renderer: (detail: MarginalDetail) => void) => void;
  refreshMarginals?: () => void;
};

function paintMarginals(renderer: MarginalRenderer | null | undefined, chrome: PageChromeSnapshot) {
  for (const slot of renderer?.heads ?? []) paintPageChromeSlot(slot, chrome.header, chrome.headerVisible);
  for (const slot of renderer?.feet ?? []) paintPageChromeSlot(slot, chrome.footer, chrome.footerVisible);
}

function txtScrollMetrics(scroller: HTMLElement, pre: HTMLPreElement, header: HTMLElement | null, footer: HTMLElement | null) {
  const headerHeight = header?.offsetHeight ?? 0;
  const footerHeight = footer?.offsetHeight ?? 0;
  const viewportHeight = Math.max(1, scroller.clientHeight - headerHeight - footerHeight);
  const range = Math.max(0, pre.scrollHeight - viewportHeight);
  return { viewportHeight, range, pages: Math.max(1, Math.ceil(pre.scrollHeight / viewportHeight)) };
}

type Page = 'home' | 'shelf' | 'notes' | 'stats' | 'me' | 'settings' | 'storage' | 'admin';
const GUEST_FLAG = 'iread.guest';
type ImportItem = { id: string; name: string; file: File; status: 'queued' | 'importing' | 'done' | 'error'; error?: string };
type ShelfSort = 'recent' | 'added' | 'title' | 'author' | 'progress' | 'status';
type ShelfSortDir = 'asc' | 'desc';
type ShelfLayout = 'auto' | 'two' | 'three' | 'four' | 'five' | 'compact';
const SHELF_SORTS: [ShelfSort, string][] = [
  ['recent', '最近阅读'], ['added', '添加时间'], ['title', '书名'], ['author', '作者'], ['progress', '阅读进度'], ['status', '阅读状态'],
];
const SHELF_SORT_DEFAULT_DIR: Record<ShelfSort, ShelfSortDir> = {
  recent: 'desc', added: 'desc', title: 'asc', author: 'asc', progress: 'desc', status: 'asc',
};
const SHELF_LAYOUTS: [ShelfLayout, string][] = [
  ['auto', '自动'], ['two', '两列'], ['three', '三列'], ['four', '四列'], ['five', '五列'], ['compact', '紧凑'],
];
const BOOK_STATUS_RANK: Record<string, number> = { reading: 0, want: 1, shelved: 2, finished: 3, dropped: 4 };
let shelfReadyMarked = false;
const SHELF_RENDER_PAGE = 120;

const navItems = [
  { key: 'home', label: '阅读', aria: '阅读首页', icon: 'home' },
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
  const [page, setPage] = useState<Page>('home');
  const [settingsReturn, setSettingsReturn] = useState<Page>('me');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('preferences');
  const [statsReportYear, setStatsReportYear] = useState<number | null>(null);
  const [statsBookId, setStatsBookId] = useState<string | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [recordBooks, setRecordBooks] = useState<Book[]>([]);
  const [settings, setSettings] = useState<ReaderSettings | null>(null);
  const settingsRef = useRef<ReaderSettings | null>(null);
  const settingsSaveSeq = useRef(0);
  settingsRef.current = settings;
  const [fonts, setFonts] = useState<FontEntry[]>([]);
  const [reading, setReading] = useState<{ book: Book; settings: ReaderSettings; anchor?: { cfi?: string; fraction?: number; locator?: PdfLocator }; origin?: BookOpenOrigin } | null>(null);
  const [openingBook, setOpeningBook] = useState<{ book: Book; origin?: BookOpenOrigin } | null>(null);
  const [closingBook, setClosingBook] = useState<{ book: Book; origin?: BookOpenOrigin } | null>(null);
  const [openingReady, setOpeningReady] = useState(false);
  const [openingReversing, setOpeningReversing] = useState(false);
  const openingTimer = useRef<number | undefined>(undefined);
  const openingFallbackTimer = useRef<number | undefined>(undefined);
  const openingStarted = useRef(false);
  const openingRequested = useRef(false);
  const closingTimer = useRef<number | undefined>(undefined);
  const pageRef = useRef(page); pageRef.current = page;
  const readingRef = useRef(reading); readingRef.current = reading;
  const settingsReturnRef = useRef(settingsReturn); settingsReturnRef.current = settingsReturn;
  const guardActiveRef = useRef(false);
  const suppressPopRef = useRef(false);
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
  const openReadingArchive = (book: Book) => {
    setStatsReportYear(null);
    setStatsBookId(book.id);
    goPage('stats');
  };
  const openSettings = (from: Page, section: SettingsSection = 'preferences') => {
    setSettingsReturn(from);
    setSettingsSection(section);
    goPage('settings');
  };
  useEffect(() => { restorePageScroll(100); }, [page]);
  useEffect(() => () => {
    if (openingTimer.current) window.clearTimeout(openingTimer.current);
    if (openingFallbackTimer.current) window.clearTimeout(openingFallbackTimer.current);
    if (closingTimer.current) window.clearTimeout(closingTimer.current);
  }, []);
  useEffect(() => {
    if (!reading && !closingBook) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, [reading, closingBook]);
  const [toast, setToast] = useState('');
  const update = useUpdateState();
  const [booting, setBooting] = useState(() => !!getToken() || localStorage.getItem(GUEST_FLAG) === '1');
  const [bootError, setBootError] = useState('');
  const [offline, setOffline] = useState(!navigator.onLine);
  const [syncState, setSyncState] = useState(getSyncState);
  const [changingPassword, setChangingPassword] = useState(false);
  const [guest, setGuest] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [importItems, setImportItems] = useState<ImportItem[]>([]);
  useEffect(() => {
    if (reading || closingBook) return;
    if (booting || bootError) { applyShellStatusBarColor('paper'); return; }
    const authScreen = (!user && !guest) || (guest && !user && authOpen) || (!!user && (user.mustChangePassword || changingPassword));
    if (authScreen) applyAuthStatusBarColor();
    else applyShellStatusBarColor(settings?.theme ?? 'paper');
  }, [authOpen, bootError, booting, changingPassword, closingBook, guest, reading, settings?.theme, user]);
  const load = useCallback(async (options: { fast?: boolean } = {}) => {
    if (!options.fast) await backfillBookInfo().catch(() => undefined);
    const [all, prefs, files] = await Promise.all([
      db.books.toArray(), getSettings(), db.files.toCollection().primaryKeys(),
    ]);
    const available = new Set(files);
    for (const book of all) book.source = available.has(book.id) ? 'local' : 'server';
    setBooks(all.filter(book => !book.deleted).sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt)));
    if (!shelfReadyMarked) { shelfReadyMarked = true; perfMark('shelf-ready'); }
    setRecordBooks([...all].sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt)));
    setSettings(prefs);
    if (options.fast) {
      // The first frame should show the cached library immediately. Metadata
      // backfill and font registration can finish silently afterwards.
      void backfillBookInfo().then(changed => changed ? void load() : undefined).catch(() => undefined);
      void loadFontMetadata().then(setFonts).catch(() => setFonts([]));
    } else {
      await loadFontMetadata().then(setFonts).catch(() => setFonts([]));
    }
  }, []);

  useEffect(() => {
    if (!getToken()) return;
    let cancelled = false;
    const cached = navigator.onLine ? bootAccount() : offlineAccount();

    const verify = async (cachedId?: number) => {
      if (!navigator.onLine) { setOffline(true); return; }
      let account: UserInfo;
      try {
        account = await fetchMe();
        if (cancelled) return;
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) { resetSession(); return; }
        if (error instanceof ApiError && error.status === 0) { setOffline(true); return; }
        // Keep the cached local library available if the verification request
        // itself fails; sync and the next foreground reconnect can retry.
        setToast('无法刷新账号，正在使用本地缓存');
        return;
      }
      if (cachedId && account.id !== cachedId) {
        rememberAccount(account);
        window.location.reload();
        return;
      }
      rememberAccount(account);
      setOffline(false);
      setUser(account);
    };

    if (cached) {
      selectAccountDatabase(cached.id);
      void load({ fast: true }).then(() => {
        if (!cancelled) setUser(current => current ?? cached);
      }).catch(err => {
        if (!cancelled) setBootError(err instanceof Error ? err.message : '无法加载本地书架');
      }).finally(() => {
        if (!cancelled) setBooting(false);
      });
      void verify(cached.id).catch(() => undefined);
      return () => { cancelled = true; };
    }

    const boot = async () => {
      let account: UserInfo;
      try {
        account = await fetchMe();
        if (cancelled) return;
        rememberAccount(account);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) { setToken(''); return; }
        const fallback = error instanceof ApiError && error.status === 0 && offlineAccount();
        if (!fallback) throw error;
        account = fallback;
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

  const ensureBackGuard = useCallback(() => {
    const current = window.history.state;
    const state = current && typeof current === 'object' ? current : {};
    if ((state as { ireadBackGuard?: boolean }).ireadBackGuard) {
      guardActiveRef.current = true;
      return;
    }
    window.history.pushState({ ...state, ireadBackGuard: true }, '');
    guardActiveRef.current = true;
  }, []);

  const removeBackGuard = useCallback(() => {
    const current = window.history.state;
    if (!(current && typeof current === 'object' && (current as { ireadBackGuard?: boolean }).ireadBackGuard)) {
      guardActiveRef.current = false;
      return;
    }
    guardActiveRef.current = false;
    suppressPopRef.current = true;
    window.history.back();
  }, []);

  const handleSemanticBack = useCallback((): boolean => {
    const pageNow = pageRef.current;
    const keepForPage = (): boolean => pageNow !== 'home' || !!readingRef.current;

    const selectScrims = document.querySelectorAll<HTMLElement>('.custom-select-scrim');
    if (selectScrims.length) {
      selectScrims[selectScrims.length - 1].click();
      return keepForPage();
    }
    const dialog = document.querySelector<HTMLDialogElement>('dialog.dialog-panel[open]');
    if (dialog) {
      dialog.querySelector<HTMLButtonElement>('.dialog-cancel')?.click();
      return keepForPage();
    }
    const sheets = document.querySelectorAll<HTMLElement>('.sheet-panel');
    if (sheets.length) {
      const sheet = sheets[sheets.length - 1];
      (sheet.querySelector<HTMLButtonElement>('.sheet-back') ?? sheet.querySelector<HTMLButtonElement>('.sheet-close'))?.click();
      return keepForPage();
    }
    const category = document.querySelector<HTMLElement>('.category-manager');
    if (category) {
      category.querySelector<HTMLElement>('.category-manager-head button[aria-label]')?.click();
      return keepForPage();
    }
    const editor = document.querySelector<HTMLElement>('.meta-editor');
    if (editor) {
      const cancel = [...editor.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === '取消');
      cancel?.click();
      return keepForPage();
    }
    const report = document.querySelector<HTMLElement>('.reading-report');
    if (report) {
      report.querySelector<HTMLButtonElement>('.subpage-back')?.click();
      return keepForPage();
    }
    if (readingRef.current) {
      const menu = document.querySelector<HTMLElement>('.reader-menu');
      if (menu) {
        menu.querySelector<HTMLButtonElement>('.reader-menu-close')?.click();
        return true;
      }
      const selection = document.querySelector<HTMLElement>('.reader-selection');
      if (selection) {
        [...selection.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === '取消')?.click();
        return true;
      }
      const footnote = document.querySelector<HTMLElement>('.footnote-popover');
      if (footnote) {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        return true;
      }
      const readerBack = document.querySelector<HTMLButtonElement>('.reader-bar button[aria-label="返回书架"]');
      if (readerBack) {
        readerBack.click();
        return pageNow !== 'home';
      }
      setReading(null);
      return pageNow !== 'home';
    }
    if (pageNow === 'home') return false;
    let target: Page = 'home';
    if (pageNow === 'settings') target = settingsReturnRef.current;
    else if (pageNow === 'storage' || pageNow === 'admin') target = 'me';
    setPage(target);
    return target !== 'home';
  }, []);

  useEffect(() => {
    const onPop = () => {
      if (suppressPopRef.current) {
        suppressPopRef.current = false;
        return;
      }
      guardActiveRef.current = false;
      if (handleSemanticBack()) ensureBackGuard();
    };
    const onEdgeBack = () => {
      if (guardActiveRef.current) window.history.back();
      else if (handleSemanticBack()) ensureBackGuard();
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('iread-edge-back', onEdgeBack);
    const edgeController = new AbortController();
    installEdgeBackGesture(
      document,
      () => !!readingRef.current || pageRef.current !== 'home',
      () => window.dispatchEvent(new Event('iread-edge-back')),
      edgeController.signal,
    );
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('iread-edge-back', onEdgeBack);
      edgeController.abort();
    };
  }, [ensureBackGuard, handleSemanticBack]);

  useEffect(() => {
    if (!user && !guest) return;
    if (page !== 'home' || reading) ensureBackGuard();
    else removeBackGuard();
  }, [user, guest, page, reading, ensureBackGuard, removeBackGuard]);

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
    rememberAccount(account);
    window.location.reload();
  };
  const applySettingsPatch = (patch: Partial<ReaderSettings>) => {
    const base = settingsRef.current;
    if (base) {
      const next = { ...base, ...patch };
      settingsRef.current = next;
      cacheLocalSettings(next, true);
      setSettings(next);
      setReading(prev => prev ? { ...prev, settings: { ...prev.settings, ...patch } } : prev);
    }
    const seq = ++settingsSaveSeq.current;
    void saveSettings(patch).then(saved => {
      if (settingsSaveSeq.current !== seq) return;
      settingsRef.current = saved;
      cacheLocalSettings(saved);
      setSettings(saved);
    }).catch(() => setToast('设置保存失败'));
  };
  const beginOpeningAnimation = () => {
    if (!openingRequested.current || openingStarted.current) return;
    openingStarted.current = true;
    setOpeningReady(true);
    if (openingFallbackTimer.current) window.clearTimeout(openingFallbackTimer.current);
    if (openingTimer.current) window.clearTimeout(openingTimer.current);
    openingTimer.current = window.setTimeout(() => {
      setOpeningBook(null);
      setOpeningReady(false);
      openingStarted.current = false;
      openingRequested.current = false;
      // Some engines measure the transformed page while opening; restore the
      // real layout once the transition is finished.
      window.dispatchEvent(new Event('resize'));
    }, 700);
  };
  const finalizeClose = (closed: NonNullable<typeof reading>) => {
    setClosingBook(null);
    setOpeningBook(null);
    setOpeningReady(false);
    setOpeningReversing(false);
    openingStarted.current = false;
    openingRequested.current = false;
    setReading(null);
    restorePageScroll(120);
    void (async () => {
      try {
        if (closed.book.rereading) {
          const progress = await getProgress(closed.book.id);
          if (progress && progress.fraction >= 0.995) {
            await finishReread(closed.book.id);
            setToast('二刷完成');
          }
        }
      } catch { /* closing the reader must still finish */ }
      await load();
    })();
  };
  const closeReader = () => {
    const closed = reading;
    if (!closed || closingBook || openingReversing) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (openingTimer.current) window.clearTimeout(openingTimer.current);
    if (openingFallbackTimer.current) window.clearTimeout(openingFallbackTimer.current);
    // If Back is pressed while the shared-element transition is running,
    // reverse the actual running animations from their current progress.
    if (openingBook && openingReady) {
      const roots = [...document.querySelectorAll<HTMLElement>('.reader-layer, .book-open-overlay, .book-open-backdrop')];
      const animations = document.getAnimations().filter(animation => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        if (!(target instanceof Element)) return false;
        return roots.some(root => root === target || root.contains(target));
      });
      if (animations.length) {
        setOpeningReversing(true);
        let longest = 0;
        for (const animation of animations) {
          longest = Math.max(longest, Number(animation.currentTime) || 0);
          animation.playbackRate = -1;
          if (animation.playState === 'finished' || animation.playState === 'paused') animation.play();
        }
        if (closingTimer.current) window.clearTimeout(closingTimer.current);
        closingTimer.current = window.setTimeout(() => finalizeClose(closed), Math.min(700, longest + 70));
        return;
      }
    }
    // If content was still loading there is no running transition to reverse.
    if (openingBook && !openingReady) {
      finalizeClose(closed);
      return;
    }
    setOpeningBook(null);
    setOpeningReady(false);
    setOpeningReversing(false);
    openingStarted.current = false;
    openingRequested.current = false;
    if (!closed.settings.eink && !reduced) {
      setClosingBook({ book: closed.book, origin: closed.origin });
      if (closingTimer.current) window.clearTimeout(closingTimer.current);
      closingTimer.current = window.setTimeout(() => finalizeClose(closed), 700);
    } else {
      finalizeClose(closed);
    }
  };
  if (booting) return <main className="page-content" role="status">正在加载书架…</main>;
  if (bootError) return <main className="page-content"><p role="alert">{bootError}</p><button onClick={() => window.location.reload()}>重试</button><button onClick={resetSession}>返回登录</button></main>;
  if (!user && !guest) return <AuthScreen onAuthed={finishAuth} onGuest={enterGuest} />;
  if (guest && !user && authOpen) return <AuthScreen onAuthed={finishAuth} onGuest={() => setAuthOpen(false)} guest />;
  if (user && (user.mustChangePassword || changingPassword)) return <PasswordChange onDone={resetSession} onCancel={() => void signOut()} />;
  if (!settings) return null;
  const continueBook = async (book: Book, source?: HTMLElement) => {
    const rect = source?.getBoundingClientRect();
    const origin = rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined;
    let target = book;
    if (book.source === 'server' && offline) { setToast('离线时无法打开云端书籍'); return; }
    if (target.status === 'finished' && !target.rereading) {
      const choice = await chooseDialog({
        title: '这本书已经读完',
        message: `《${target.title}》要继续原来的进度，还是从第一章重新二刷？`,
        options: [
          { value: 'continue', label: '继续原来进度', hint: '不重置进度，不重复累计章节字数' },
          { value: 'reread', label: '从第一章二刷', hint: '从头开始，本次读完的章节字数可再次累计' },
        ],
      });
      if (!choice) return;
      if (choice === 'reread') {
        try {
          target = await startReread(target.id) ?? target;
        } catch {
          setToast('无法开始二刷');
          return;
        }
      }
    }
    if (!target.status || target.status === 'want') void setBookStatus(target.id, 'reading');
    savePageScroll();
    setReading({ book: target, settings, origin });
    if (!settings.eink && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      openingRequested.current = true;
      openingStarted.current = false;
      setOpeningReady(false);
      setOpeningBook({ book: target, origin });
      if (openingFallbackTimer.current) window.clearTimeout(openingFallbackTimer.current);
      openingFallbackTimer.current = window.setTimeout(beginOpeningAnimation, 1800);
    }
  };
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
  const activeNav = page === 'admin' || page === 'storage' ? 'me' : page === 'settings' ? settingsReturn : page;
  const uploadProgress = syncState.uploading;
  const uploadPercent = uploadProgress && uploadProgress.total > 0 ? Math.min(100, Math.round(uploadProgress.loaded / uploadProgress.total * 100)) : 0;
  const syncLabel = guest ? '登录同步' : offline ? '离线 · 等待联网' : uploadProgress ? `上传 ${uploadPercent}%` : syncState.running ? '正在同步…' : syncState.lastError ? '重试同步' : '↻ 同步';
  const shell = <div className={`app-shell theme-${settings.theme}${reading || closingBook ? ' app-shell-under-reader' : ''}`} style={uiStyle} aria-hidden={reading || closingBook ? true : undefined} inert={reading || closingBook ? true : undefined}>
    <header className="app-nav">
      <button type="button" className="brand" onClick={() => goPage('home')} aria-label="iRead 首页">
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
      {!offline && uploadProgress && <div className="upload-progress" role="status" aria-live="polite">
        <span>正在上传{uploadProgress.kind === 'font' ? `字体 ${uploadProgress.name}` : `《${uploadProgress.name}》`} · {uploadPercent}% · {formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}</span>
        <button type="button" onClick={cancelUpload}>取消上传</button>
      </div>}
      {!offline && syncState.lastError && <p className="sync-error" role="alert">{syncState.lastError}</p>}
      {page === 'home' && <Home books={books} goals={settings.readingGoals} onOpen={(book, source) => void continueBook(book, source)}
        onShelf={() => goPage('shelf')} onSetup={() => openSettings('home', 'goals')} onYearReport={() => { setStatsReportYear(new Date().getFullYear()); goPage('stats'); }} />}
      {page === 'shelf' && <Shelf books={books} bookInfoSource={settings.bookInfoSource} onImport={handleImport} onOpen={(book, source) => void continueBook(book, source)} onReadingArchive={openReadingArchive} reload={load} notify={setToast} offline={offline} importItems={importItems} onRetryImports={retryImports} onDismissImports={() => setImportItems([])} />}
      {page === 'notes' && <Notes books={recordBooks} theme={settings.theme} onOpen={(bookId, anchor) => {
        const book = recordBooks.find(b => b.id === bookId);
        if (!book || book.deleted) return setToast('这本书已从书架移除，仅保留阅读记录');
        if (book.source === 'server') return setToast('请先在书架下载这本书，再定位原文');
        if (!book.status || book.status === 'want') void setBookStatus(book.id, 'reading');
        savePageScroll();
        setReading({ book, settings, anchor });
      }} />}
      {page === 'stats' && <Stats books={recordBooks} goals={settings.readingGoals} onOpenSettings={() => openSettings('stats', 'goals')} initialReportYear={statsReportYear} onReportOpened={() => setStatsReportYear(null)} initialBookId={statsBookId} onBookOpened={() => setStatsBookId(null)} />}
      {page === 'me' && <Account user={user} guest={guest} offline={offline} books={books} syncState={syncState} onSync={() => void sync()} onSettings={(section) => openSettings('me', section)} onStorage={() => goPage('storage')}
        onAdmin={() => goPage('admin')} onChangePassword={() => setChangingPassword(true)} onSignOut={() => void signOut()} onLogin={() => setAuthOpen(true)}
        notify={setToast} onDeleteAccount={() => void deleteCurrentAccount()} />}
      {page === 'settings' && <>
        <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={() => goPage(settingsReturn)}><Icon name="back" size={16} />{settingsReturn === 'me' ? '返回我的' : settingsReturn === 'home' ? '返回阅读' : settingsReturn === 'stats' ? '返回统计' : '返回'}</button></div>
        <Settings section={settingsSection} settings={settings} fonts={fonts} onSave={applySettingsPatch}
          onFontsChanged={async () => { try { setFonts(await loadFontMetadata()); } catch { setToast('无法读取字体'); } }} notify={setToast} />
      </>}
      {page === 'storage' && <>
        <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={() => goPage('me')}><Icon name="back" size={16} />返回我的</button></div>
        <StorageSettings isAdmin={!!user?.isAdmin} notify={setToast} />
      </>}
      {page === 'admin' && user && user.isAdmin && !offline && <>
        <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={() => goPage('me')}><Icon name="back" size={16} />返回我的</button></div>
        <Admin user={user} />
      </>}
    </main>
    {update.available ? <div className="update-toast" role="status">
      <span>{update.activating ? '正在更新 iRead…' : '发现新版本'}</span>
      <button type="button" disabled={update.activating} onClick={() => void applyUpdate()}>{update.activating ? '请稍候' : '刷新'}</button>
    </div> : toast && <div className="toast" role="status">{toast}</div>}
    <DialogHost />
  </div>;
  const overlayTheme = (book: Book) => (book.readerTheme && book.readerTheme !== 'inherit' ? book.readerTheme : settings.theme);
  if (!reading) return shell;
  const activeOpening = openingBook && openingReady ? openingBook : null;
  const animation = activeOpening ?? closingBook;
  const layout = animation ? computeBookOpenLayout(animation.origin) : null;
  return <>
    {shell}
    <div className={`reader-layer${openingBook && !openingReady ? ' is-opening-pending' : ''}${activeOpening ? ' is-opening' : ''}${closingBook ? ' is-closing' : ''}${layout ? ' is-book-anim' : ''}${layout?.landscape ? ' is-landscape' : ''}`} style={layout?.readerStyle}>
      <Reader book={reading.book} settings={reading.settings} fonts={fonts} anchor={reading.anchor} closing={!!closingBook || openingReversing}
        onReady={beginOpeningAnimation} onSettings={applySettingsPatch} onClose={closeReader} />
    </div>
    {openingBook && <BookOpenOverlay book={openingBook.book} origin={openingBook.origin} waiting={!openingReady} theme={overlayTheme(openingBook.book)} />}
    {closingBook && <BookOpenOverlay book={closingBook.book} origin={closingBook.origin} mode="close" theme={overlayTheme(closingBook.book)} />}
  </>;
}

function CategoryManager({ collections, books, onClose, onNewCategory, onCategoryMenu, onOpenCategory, onOpenShelfMenu }: {
  collections: Collection[]; books: Book[];
  onClose: () => void; onNewCategory: () => void;
  onCategoryMenu: (collection: Collection) => void;
  onOpenCategory: (id: string) => void;
  onOpenShelfMenu: () => void;
}) {
  const [expanded, setExpanded] = useState(() => new Set(collections.map(c => c.id)));
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
  const childrenOf = (parentId?: string) => collections
    .filter(c => (c.parentId || undefined) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const subtreeIds = (id: string) => {
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of collections) {
        if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
      }
    }
    return ids;
  };
  const bookCount = (id: string) => {
    const ids = subtreeIds(id);
    return books.filter(book => !!book.collectionId && ids.has(book.collectionId)).length;
  };
  const depthOf = (id: string) => {
    let depth = 0;
    const seen = new Set<string>();
    let current = collections.find(c => c.id === id);
    while (current?.parentId && !seen.has(current.parentId)) {
      seen.add(current.parentId);
      const parent = collections.find(c => c.id === current!.parentId);
      if (!parent) break;
      depth += 1;
      current = parent;
    }
    return depth;
  };
  const parentsWithChildren = collections.filter(c => collections.some(child => child.parentId === c.id));
  const allExpanded = parentsWithChildren.length > 0 && parentsWithChildren.every(c => expanded.has(c.id));
  const toggleAll = () => {
    setExpanded(allExpanded ? new Set<string>() : new Set(collections.map(c => c.id)));
  };
  const toggleOne = (id: string) => {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const row = (category: Collection, depth: number): ReactNode => {
    const children = childrenOf(category.id);
    const hasChildren = children.length > 0;
    const isExpanded = expanded.has(category.id);
    return <div className="category-manage-row" key={category.id} style={{ paddingLeft: `${18 + depth * 30}px` }}>
      {hasChildren ? <button type="button" className={`category-manage-toggle${isExpanded ? ' is-open' : ''}`} aria-label={`${isExpanded ? '收起' : '展开'}分类：${category.name}`} onClick={() => toggleOne(category.id)}><Icon name="chevron" size={18} /></button>
        : <span className="category-manage-toggle-spacer" aria-hidden="true" />}
      <button type="button" className="category-manage-name" onClick={() => hasChildren ? toggleOne(category.id) : onOpenCategory(category.id)}>
        <Icon name="folder" size={23} /><span>{category.name}</span>
      </button>
      <span className="category-manage-count">{bookCount(category.id)}</span>
      <button type="button" className="category-manage-more" aria-label={`分类操作：${category.name}`} onClick={() => onCategoryMenu(category)}><Icon name="more" size={20} /></button>
    </div>;
  };
  const rows = (parentId?: string, depth = 0): ReactNode[] => childrenOf(parentId).flatMap(category => {
    const result: ReactNode[] = [row(category, depth)];
    if (!query.trim() && expanded.has(category.id)) result.push(...rows(category.id, depth + 1));
    return result;
  });
  const normalizedQuery = query.trim().toLowerCase();
  const searchRows = collections
    .filter(category => category.name.toLowerCase().includes(normalizedQuery))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map(category => row(category, depthOf(category.id)));
  return <div className="category-manager" role="dialog" aria-modal="true" aria-label="分类管理">
    <header className="category-manager-head">
      <button type="button" className="category-manager-icon" aria-label="返回书架" onClick={onClose}><Icon name="back" size={24} /></button>
      <h1>分类管理</h1>
      <div className="category-manager-actions">
        <button type="button" className="category-manager-icon" aria-label="搜索分类" aria-pressed={searchOpen} onClick={() => { setSearchOpen(v => !v); if (searchOpen) setQuery(''); }}><Icon name="search" size={23} /></button>
        <button type="button" className="category-manager-icon" aria-label="新建分类" onClick={onNewCategory}><Icon name="plus" size={24} /></button>
        <button type="button" className="category-manager-icon" aria-label="分类管理操作" aria-haspopup="dialog" onClick={() => setMenuOpen(true)}><Icon name="more" size={23} /></button>
      </div>
    </header>
    {searchOpen && <label className="category-manage-search"><Icon name="search" size={18} /><input autoFocus aria-label="搜索分类" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索分类" /></label>}
    <div className="category-manager-summary">
      <span>{collections.length} 个分类</span>
      {parentsWithChildren.length > 0 && <button type="button" onClick={toggleAll}>{allExpanded ? '收起全部' : '展开全部'}</button>}
    </div>
    <div className="category-manage-list">
      {normalizedQuery ? searchRows : rows()}
      {!collections.length && <div className="category-manage-empty">还没有分类，点击右上角 + 创建。</div>}
      {!!collections.length && normalizedQuery && !searchRows.length && <div className="category-manage-empty">没有找到匹配的分类。</div>}
    </div>
    <div className="category-manage-foot">
      <p>点击文件夹展开子分类；分类右侧 ⋮ 可新建子分类、重命名或删除。</p>
      <button type="button" className="category-manage-sort-link" onClick={onOpenShelfMenu}>调整书架排序</button>
    </div>
    {menuOpen && <Sheet title="分类管理" onClose={() => setMenuOpen(false)}>
      <SheetSectionList onClose={() => setMenuOpen(false)} sections={[{
        title: '操作',
        items: [
          { label: '新建分类', hint: '创建一级分类', icon: <Icon name="plus" size={18} />, onSelect: onNewCategory },
          { label: allExpanded ? '收起全部分类' : '展开全部分类', hint: '切换分类树展开状态', icon: <Icon name="list" size={18} />, onSelect: toggleAll },
          { label: '调整书架排序', hint: '返回书架并打开排序与布局', icon: <Icon name="settings" size={18} />, onSelect: onOpenShelfMenu },
        ],
      }]} />
    </Sheet>}
  </div>;
}

function CategoryPicker({ collections, books, selectedId, bookTitle, onClose, onSelect }: {
  collections: Collection[]; books: Book[]; selectedId?: string; bookTitle: string;
  onClose: () => void; onSelect: (categoryId?: string) => void;
}) {
  const [expanded, setExpanded] = useState(() => new Set(collections.map(c => c.id)));
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
  const childrenOf = (parentId?: string) => collections
    .filter(c => (c.parentId || undefined) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const subtreeIds = (id: string) => {
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of collections) {
        if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
      }
    }
    return ids;
  };
  const bookCount = (id: string) => {
    const ids = subtreeIds(id);
    return books.filter(book => !!book.collectionId && ids.has(book.collectionId)).length;
  };
  const toggleOne = (id: string) => {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const row = (category: Collection, depth: number): ReactNode => {
    const hasChildren = collections.some(child => child.parentId === category.id);
    const isExpanded = expanded.has(category.id);
    return <div className="category-manage-row category-pick-row" key={category.id} style={{ paddingLeft: `${18 + depth * 30}px` }}>
      {hasChildren ? <button type="button" className={`category-manage-toggle${isExpanded ? ' is-open' : ''}`} aria-label={`${isExpanded ? '收起' : '展开'}分类：${category.name}`} onClick={() => toggleOne(category.id)}><Icon name="chevron" size={18} /></button>
        : <span className="category-manage-toggle-spacer" aria-hidden="true" />}
      <button type="button" className="category-manage-name" onClick={() => onSelect(category.id)}>
        <Icon name="folder" size={23} /><span>{category.name}</span>
      </button>
      <span className="category-manage-count">{bookCount(category.id)}</span>
      {selectedId === category.id ? <Icon name="check" size={20} /> : <span className="category-pick-check-spacer" aria-hidden="true" />}
    </div>;
  };
  const rows = (parentId?: string, depth = 0): ReactNode[] => childrenOf(parentId).flatMap(category => {
    const result: ReactNode[] = [row(category, depth)];
    if (expanded.has(category.id)) result.push(...rows(category.id, depth + 1));
    return result;
  });
  return <div className="category-manager category-picker" role="dialog" aria-modal="true" aria-label="移动到分类">
    <header className="category-manager-head">
      <button type="button" className="category-manager-icon" aria-label="返回书籍操作" onClick={onClose}><Icon name="back" size={24} /></button>
      <h1>移动到分类</h1>
    </header>
    <p className="category-picker-book">《{bookTitle}》</p>
    <div className="category-manage-list">
      <div className="category-manage-row category-pick-row" style={{ paddingLeft: '18px' }}>
        <span className="category-manage-toggle-spacer" aria-hidden="true" />
        <button type="button" className="category-manage-name" onClick={() => onSelect(undefined)}>
          <Icon name="list" size={23} /><span>未分类</span>
        </button>
        {!selectedId ? <Icon name="check" size={20} /> : <span className="category-pick-check-spacer" aria-hidden="true" />}
      </div>
      {rows()}
      {!collections.length && <div className="category-manage-empty">还没有分类，请先在书架中创建分类。</div>}
    </div>
    <div className="category-manage-foot"><p>选择后立即将这本书移动到该分类。</p></div>
  </div>;
}

function DeleteBookSheet({ book, offline, onClose, onConfirm }: {
  book: Book; offline: boolean; onClose: () => void; onConfirm: (mode: 'local' | 'all', keepRecords: boolean) => void;
}) {
  const local = book.source === 'local';
  const cloud = !!book.blobId;
  const localDisabled = !local || !cloud;
  const allDisabled = cloud && offline;
  const [mode, setMode] = useState<'local' | 'all'>(local && cloud && !allDisabled ? 'local' : 'all');
  const [keepRecords, setKeepRecords] = useState(true);
  return <Sheet title="删除书籍" onClose={onClose}>
    <p className="sheet-book-name">《{book.title}》</p>
    <p className="muted delete-scope-hint">请选择删除范围。仅删除本机缓存不会影响其他设备和云端文件。</p>
    <fieldset className="delete-scope">
      <legend>删除范围</legend>
      <label className={localDisabled ? 'is-disabled' : ''}>
        <input type="radio" name={`delete-scope-${book.id}`} checked={mode === 'local'} disabled={localDisabled} onChange={() => setMode('local')} />
        <span><strong>仅删除本机缓存</strong><small>{!local ? '本机没有缓存' : !cloud ? '这本书没有云端副本，不能只删除本机文件' : '保留书架、云端文件、进度和笔记，可重新下载'}</small></span>
      </label>
      <label className={allDisabled ? 'is-disabled' : ''}>
        <input type="radio" name={`delete-scope-${book.id}`} checked={mode === 'all'} disabled={allDisabled} onChange={() => setMode('all')} />
        <span><strong>删除本机缓存和云端</strong><small>{cloud ? (offline ? '离线时不可用，请联网后重试' : '移除本机和云端的书籍文件，并同步到所有设备') : '删除本机唯一副本'}</small></span>
      </label>
    </fieldset>
    {mode === 'all' && <label className="delete-keep-records"><input type="checkbox" checked={keepRecords} onChange={event => setKeepRecords(event.target.checked)} /><span>保留阅读记录（进度、笔记、书签和统计）</span></label>}
    {mode === 'local' && <p className="muted font-hint">阅读进度、笔记、书签和统计始终保留。</p>}
    <div className="delete-scope-actions">
      <button type="button" className="secondary" onClick={onClose}>取消</button>
      <button type="button" className="primary danger" disabled={mode === 'local' ? localDisabled : allDisabled} onClick={() => onConfirm(mode, keepRecords)}>确认删除</button>
    </div>
  </Sheet>;
}

function Shelf({ books, bookInfoSource, onImport, onOpen, onReadingArchive, reload, notify, offline, importItems, onRetryImports, onDismissImports }: {
  books: Book[]; bookInfoSource: ReaderSettings['bookInfoSource']; onImport: (files: File[]) => void; onOpen: (book: Book, source?: HTMLElement) => void; onReadingArchive: (book: Book) => void;
  reload: () => Promise<void>; notify: (message: string) => void; offline: boolean;
  importItems: ImportItem[]; onRetryImports: () => void; onDismissImports: () => void;
}) {
  const [query, setQuery] = useState('');
  const displayTitle = (book: Book) => bookInfoSource === 'filename'
    ? (book.fileName || book.title)
    : (book.metadataTitle || book.title);
  const displayAuthor = (book: Book) => book.metadataAuthor || book.author || '未知作者';
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<{ book: Book; title: string; author: string; cover?: string; tags: string } | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [collectionId, setCollectionId] = useState('all');
  const [tagFilter, setTagFilter] = useState('all');
  const [sort, setSort] = useState<ShelfSort>(() => {
    try {
      const saved = localStorage.getItem('iread.shelfSort');
      return SHELF_SORTS.some(([key]) => key === saved) ? saved as ShelfSort : 'recent';
    } catch { return 'recent'; }
  });
  const [sortDir, setSortDir] = useState<ShelfSortDir>(() => {
    try {
      const saved = localStorage.getItem('iread.shelfSortDir');
      return saved === 'asc' || saved === 'desc' ? saved : 'desc';
    } catch { return 'desc'; }
  });
  const [progressMap, setProgressMap] = useState<Record<string, number>>({});
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [cardMenu, setCardMenu] = useState<Book | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Book | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<Collection | null>(null);
  const [categoryManagerOpen, setCategoryManagerOpen] = useState(false);
  const [movingBook, setMovingBook] = useState<Book | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const [renderLimit, setRenderLimit] = useState(SHELF_RENDER_PAGE);
  const [layout, setLayout] = useState<ShelfLayout>(() => {
    try {
      const saved = localStorage.getItem('iread.shelfLayout');
      return saved === 'two' || saved === 'three' || saved === 'four' || saved === 'five' || saved === 'compact' ? saved : 'auto';
    } catch { return 'auto'; }
  });
  const longPress = useRef<{ timer?: number; fired: boolean; x: number; y: number; pointerType: string; run?: () => void }>({ fired: false, x: 0, y: 0, pointerType: '' });
  const releaseGuardArmed = useRef(false);
  const changeLayout = (next: ShelfLayout) => {
    setLayout(next);
    try { localStorage.setItem('iread.shelfLayout', next); } catch { /* localStorage may be unavailable */ }
  };
  const changeSort = (next: ShelfSort, closeMenu = false) => {
    setSort(next);
    setSortDir(SHELF_SORT_DEFAULT_DIR[next]);
    if (closeMenu) setMenuOpen(false);
  };
  const changeSortDir = (next: ShelfSortDir, closeMenu = false) => {
    setSortDir(next);
    if (closeMenu) setMenuOpen(false);
  };
  const clearLongPress = () => {
    if (longPress.current.timer) window.clearTimeout(longPress.current.timer);
    longPress.current.timer = undefined;
  };
  const armLongPressReleaseGuard = () => {
    if (releaseGuardArmed.current) return;
    releaseGuardArmed.current = true;
    const onUp = (event: PointerEvent) => {
      window.clearTimeout(expire);
      if (event.pointerType === 'mouse') { releaseGuardArmed.current = false; return; }
      // A long press on Android also emits compatibility mouse events when the
      // finger lifts. They must not hit the newly opened sheet backdrop and
      // immediately close it.
      const swallow = (compatEvent: Event) => {
        compatEvent.preventDefault();
        compatEvent.stopPropagation();
      };
      document.addEventListener('mousedown', swallow, true);
      document.addEventListener('click', swallow, true);
      window.setTimeout(() => {
        document.removeEventListener('mousedown', swallow, true);
        document.removeEventListener('click', swallow, true);
        releaseGuardArmed.current = false;
      }, 450);
    };
    const expire = window.setTimeout(() => {
      document.removeEventListener('pointerup', onUp, true);
      releaseGuardArmed.current = false;
    }, 2500);
    document.addEventListener('pointerup', onUp, { capture: true, once: true });
  };
  const beginLongPressTarget = (run: () => void, event: ReactPointerEvent) => {
    longPress.current.pointerType = event.pointerType;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    clearLongPress();
    longPress.current.fired = false;
    longPress.current.x = event.clientX;
    longPress.current.y = event.clientY;
    longPress.current.run = run;
    longPress.current.timer = window.setTimeout(() => {
      longPress.current.timer = undefined;
      longPress.current.fired = true;
      armLongPressReleaseGuard();
      longPress.current.run?.();
    }, 600);
  };
  const beginLongPress = (book: Book, event: ReactPointerEvent) => beginLongPressTarget(() => setCardMenu(book), event);
  const beginCategoryPress = (category: Collection, event: ReactPointerEvent) => beginLongPressTarget(() => setCategoryMenu(category), event);
  const moveLongPress = (event: ReactPointerEvent) => {
    if (!longPress.current.timer) return;
    if (Math.abs(event.clientX - longPress.current.x) > 10 || Math.abs(event.clientY - longPress.current.y) > 10) clearLongPress();
  };
  useEffect(() => () => clearLongPress(), []);
  useEffect(() => {
    if (!cardMenu && !categoryMenu) longPress.current.fired = false;
  }, [cardMenu, categoryMenu]);
  useEffect(() => {
    try {
      localStorage.setItem('iread.shelfSort', sort);
      localStorage.setItem('iread.shelfSortDir', sortDir);
    } catch { /* localStorage may be unavailable */ }
  }, [sort, sortDir]);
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
  const compareBooks = (a: Book, b: Book) => {
    const direction = sortDir === 'asc' ? 1 : -1;
    let primary = 0;
    if (sort === 'title') primary = displayTitle(a).localeCompare(displayTitle(b), 'zh-CN');
    else if (sort === 'author') primary = displayAuthor(a).localeCompare(displayAuthor(b), 'zh-CN');
    else if (sort === 'added') primary = (a.addedAt || 0) - (b.addedAt || 0);
    else if (sort === 'progress') primary = (progressMap[a.id] ?? 0) - (progressMap[b.id] ?? 0);
    else if (sort === 'status') primary = (BOOK_STATUS_RANK[a.status ?? 'want'] ?? 1) - (BOOK_STATUS_RANK[b.status ?? 'want'] ?? 1);
    else primary = (a.lastOpenedAt || a.addedAt || 0) - (b.lastOpenedAt || b.addedAt || 0);
    return primary * direction || a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id);
  };
  const sortBooks = (list: Book[]) => [...list].sort(compareBooks);
  const categoryChildren = (parentId?: string) => collections
    .filter(c => (c.parentId || undefined) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const categoryPath = (id: string) => {
    const path: Collection[] = [];
    const seen = new Set<string>();
    let current = collections.find(c => c.id === id);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      path.unshift(current);
      current = current.parentId ? collections.find(c => c.id === current!.parentId) : undefined;
    }
    return path;
  };
  const categorySubtree = (id: string) => {
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of collections) {
        if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
      }
    }
    return ids;
  };
  const allCategoryIds = new Set(collections.map(c => c.id));
  const activePath = collectionId === 'all' ? [] : categoryPath(collectionId);
  const activeRootId = activePath[0]?.id ?? 'all';
  const activeSubtree = collectionId === 'all' ? null : categorySubtree(collectionId);
  const normalizedQuery = query.trim().toLowerCase();
  const bookMatches = (book: Book) => {
    const haystack = `${displayTitle(book)} ${displayAuthor(book)} ${(book.tags ?? []).join(' ')}`.toLowerCase();
    return (!normalizedQuery || haystack.includes(normalizedQuery))
      && (tagFilter === 'all' || (book.tags ?? []).includes(tagFilter));
  };
  const searching = !!normalizedQuery || tagFilter !== 'all';
  const scopedBooks = activeSubtree
    ? books.filter(b => !!b.collectionId && activeSubtree.has(b.collectionId))
    : books;
  const searchResults = sortBooks(scopedBooks.filter(bookMatches));
  const directBooks = (activeSubtree
    ? books.filter(b => b.collectionId === collectionId)
    : books.filter(b => !b.collectionId || !allCategoryIds.has(b.collectionId))).filter(bookMatches);
  const visibleFolders = searching ? [] : categoryChildren(collectionId === 'all' ? undefined : collectionId);
  const shown = searching ? searchResults : sortBooks(directBooks);
  const rootCategories = categoryChildren(undefined);
  const visibleFolderData = visibleFolders.map(collection => {
    const ids = categorySubtree(collection.id);
    const inside = sortBooks(books.filter(book => !!book.collectionId && ids.has(book.collectionId)));
    return {
      collection, count: inside.length, preview: inside.slice(0, 4),
      progress: inside.length ? inside.reduce((sum, book) => sum + (progressMap[book.id] ?? 0), 0) / inside.length : 0,
      statusRank: inside.length ? Math.min(...inside.map(book => BOOK_STATUS_RANK[book.status ?? 'want'] ?? 1)) : 1,
    };
  });
  const mixedItems: ShelfMixedItem[] = [
    ...visibleFolderData.map(folder => ({ kind: 'folder' as const, ...folder })),
    ...shown.map(book => ({ kind: 'book' as const, book })),
  ].sort((a, b) => {
    const direction = sortDir === 'asc' ? 1 : -1;
    const nameA = a.kind === 'folder' ? a.collection.name : displayTitle(a.book);
    const nameB = b.kind === 'folder' ? b.collection.name : displayTitle(b.book);
    let primary = 0;
    if (sort === 'title') primary = nameA.localeCompare(nameB, 'zh-CN');
    else if (sort === 'author') primary = (a.kind === 'folder' ? '' : displayAuthor(a.book)).localeCompare(b.kind === 'folder' ? '' : displayAuthor(b.book), 'zh-CN');
    else if (sort === 'added') primary = (a.kind === 'folder' ? a.collection.createdAt : a.book.addedAt || 0) - (b.kind === 'folder' ? b.collection.createdAt : b.book.addedAt || 0);
    else if (sort === 'progress') primary = (a.kind === 'folder' ? a.progress : progressMap[a.book.id] ?? 0) - (b.kind === 'folder' ? b.progress : progressMap[b.book.id] ?? 0);
    else if (sort === 'status') primary = (a.kind === 'folder' ? a.statusRank : BOOK_STATUS_RANK[a.book.status ?? 'want'] ?? 1) - (b.kind === 'folder' ? b.statusRank : BOOK_STATUS_RANK[b.book.status ?? 'want'] ?? 1);
    else primary = (a.kind === 'folder' ? a.collection.updatedAt : a.book.lastOpenedAt || a.book.addedAt || 0) - (b.kind === 'folder' ? b.collection.updatedAt : b.book.lastOpenedAt || b.book.addedAt || 0);
    return primary * direction || nameA.localeCompare(nameB, 'zh-CN') || (a.kind === 'folder' ? a.collection.id : a.book.id).localeCompare(b.kind === 'folder' ? b.collection.id : b.book.id);
  });
  useEffect(() => {
    setRenderLimit(SHELF_RENDER_PAGE);
  }, [query, tagFilter, collectionId, sort, sortDir]);
  const loadMore = () => setRenderLimit(current => Math.min(mixedItems.length, current + SHELF_RENDER_PAGE));
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || mixedItems.length <= renderLimit) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setRenderLimit(current => Math.min(mixedItems.length, current + SHELF_RENDER_PAGE));
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [mixedItems.length, renderLimit]);
  const allTags = [...new Set(books.flatMap(b => b.tags ?? []))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const categoryOptions = collections
    .map(collection => ({ value: collection.id, label: categoryPath(collection.id).map(c => c.name).join(' / ') }))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
  const saveMeta = async () => {
    if (!editing || !editing.title.trim()) return;
    try {
      const tags = [...new Set(editing.tags.split(/[,，\n]+/).map(tag => tag.trim()).filter(Boolean))];
      await updateBookMeta(editing.book.id, { title: editing.title.trim(), author: editing.author.trim() || '未知作者', metadataTitle: editing.title.trim(), metadataAuthor: editing.author.trim() || '未知作者', tags, ...(editing.cover ? { cover: editing.cover } : {}) });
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
  const newCategory = async (parentId?: string) => {
    const name = await promptDialog({ title: parentId ? '新建子分类' : '新建分类', placeholder: '分类名称，如：经典文学', confirmText: '创建' });
    if (!name?.trim()) return;
    try { await addCollection(name.trim(), parentId); setCollections(await listCollections()); } catch { notify('无法创建分类'); }
  };
  const renameCategory = async (col: Collection) => {
    const name = await promptDialog({ title: '重命名分类', initialValue: col.name, confirmText: '保存' });
    if (!name?.trim() || name.trim() === col.name) return;
    try { await renameCollection(col.id, name.trim()); setCollections(await listCollections()); } catch { notify('无法重命名分类'); }
  };
  const removeCategory = async (col: Collection) => {
    if (!await confirmDialog({ title: '删除分类', message: `删除分类“${col.name}”及其子分类后，其中的书籍仍保留在书架上。`, confirmText: '删除分类', danger: true })) return;
    try { await deleteCollection(col.id); setCollectionId('all'); setCollections(await listCollections()); await reload(); } catch { notify('无法删除分类'); }
  };
  const moveBookToCategory = async (categoryId?: string) => {
    const book = movingBook;
    if (!book) return;
    try {
      await setBookCollection(book.id, categoryId);
      setMovingBook(null);
      await reload();
      notify(categoryId ? '已移动到分类' : '已移出分类');
    } catch { notify('无法移动到分类'); }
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
  const remove = (book: Book) => {
    setCardMenu(null);
    setDeleteTarget(book);
  };
  const purge = (book: Book) => {
    setEditing(null);
    setDeleteTarget(book);
  };
  const confirmDelete = async (mode: 'local' | 'all', keepRecords: boolean) => {
    const book = deleteTarget;
    if (!book) return;
    if (mode === 'local') {
      if (book.source !== 'local' || !book.blobId) {
        notify(book.blobId ? '本机没有可删除的缓存' : '这本书没有云端副本，不能只删除本机缓存');
        return;
      }
      await removeLocalBookFile(book.id);
      setDeleteTarget(null);
      await reload();
      notify('已删除本机缓存，云端文件和其他设备不受影响');
      return;
    }
    if (book.blobId) {
      if (offline) return notify('离线时无法删除云端文件，请联网后重试');
      try {
        await deleteBlob(book.blobId);
      } catch (error) {
        return notify(error instanceof Error ? `云端文件删除失败：${error.message}` : '云端文件删除失败');
      }
    }
    await purgeBook(book.id, keepRecords);
    setEditing(null);
    setDeleteTarget(null);
    await reload();
    notify(keepRecords ? '已删除本机和云端文件，阅读记录已保留' : '已删除本机和云端文件');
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
    fileInput.current?.click();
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
  const shelfSections: SheetSection[] = [
    {
      title: '导入',
      items: [
        { label: '导入书籍', hint: '从本机选择一个或多个电子书文件', icon: <Icon name="upload" size={18} />, onSelect: pickBooks },
        { label: '导入文件夹', hint: '扫描文件夹中的书籍文件', icon: <Icon name="download" size={18} />, onSelect: pickFolder },
      ],
    },
    {
      title: '分类',
      items: [
        { label: '分类管理', hint: '查看分类树、搜索分类和管理子分类', icon: <Icon name="folder" size={18} />, onSelect: () => setCategoryManagerOpen(true) },
        { label: '新建分类', hint: '创建分类后可为书籍归属，分类支持子分类', icon: <Icon name="plus" size={18} />, onSelect: () => void newCategory() },
      ],
    },
  ];
  const renderBookCard = (book: Book) => {
    const remote = book.source === 'server';
    const streamable = remote && (book.format === 'pdf' || book.format === 'epub');
    return <article className="book-card" key={book.id} data-format={book.format} data-book-id={book.id} data-source={book.source ?? 'local'}
      onPointerDown={event => beginLongPress(book, event)}
      onPointerMove={moveLongPress}
      onPointerUp={clearLongPress}
      onPointerCancel={clearLongPress}
      onPointerLeave={clearLongPress}
      onClickCapture={event => {
        if (longPress.current.fired) {
          event.preventDefault();
          event.stopPropagation();
          longPress.current.fired = false;
        }
      }}
      onContextMenu={event => {
        event.preventDefault();
        clearLongPress();
        if (longPress.current.pointerType === 'touch') {
          longPress.current.fired = true;
          armLongPressReleaseGuard();
        }
        setCardMenu(book);
      }}>
      <button className="cover" aria-label={`${remote && !streamable ? '下载' : '阅读'}《${displayTitle(book)}》`} disabled={remote && (offline || !!busy)} onClick={event => remote && !streamable ? void download(book) : onOpen(book, event.currentTarget)}>
        {book.cover ? <img className="cover-image" src={book.cover} alt="" loading="lazy" decoding="async" /> : <><span>{displayTitle(book).slice(0, 1)}</span><small>{formatLabel[book.format] || book.format.toUpperCase()}</small></>}
      </button>
      <div className="book-meta"><h3 title={displayTitle(book)}>{displayTitle(book)}</h3>
        <p className="book-author-row"><span className="book-author">{displayAuthor(book)}</span><span className="book-progress">{Math.round((progressMap[book.id] ?? 0) * 100)}%</span></p>
        {(book.tags?.length ?? 0) > 0 && <div className="book-tags">{book.tags!.slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}</div>}
      </div>
    </article>;
  };
  return <section className={`page-content shelf-page shelf-layout-${layout}${dragging ? ' is-dragging' : ''}`} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
    <div className="page-heading shelf-heading">
      <h1>我的书架</h1>
      <ActionsMenu label="书架操作" title="书架操作" open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetSectionList sections={shelfSections} onClose={() => setMenuOpen(false)} />
        {allTags.length > 0 && <section className="sheet-section">
          <h3>标签</h3>
          <div className="sheet-segments is-wrap" role="group" aria-label="标签筛选">
            {[['all', '全部标签'] as const, ...allTags.map(tag => [tag, tag] as const)].map(([key, label]) =>
              <button key={key} type="button" aria-pressed={tagFilter === key} className={tagFilter === key ? 'active' : ''} onClick={() => { setTagFilter(key); setMenuOpen(false); }}>{label}</button>)}
          </div>
        </section>}
        <section className="sheet-section">
          <h3>排序</h3>
          <div className="sheet-segments is-wrap" role="group" aria-label="排序方式">
            {SHELF_SORTS.map(([key, label]) =>
              <button key={key} type="button" aria-pressed={sort === key} className={sort === key ? 'active' : ''} onClick={() => changeSort(key, true)}>{label}</button>)}
          </div>
        </section>
        <section className="sheet-section">
          <h3>排序方向</h3>
          <div className="sheet-segments" role="group" aria-label="排序方向">
            {([['desc', '降序'], ['asc', '升序']] as const).map(([key, label]) =>
              <button key={key} type="button" aria-pressed={sortDir === key} className={sortDir === key ? 'active' : ''} onClick={() => changeSortDir(key, true)}>{label}</button>)}
          </div>
        </section>
        <section className="sheet-section">
          <h3>显示</h3>
          <div className="sheet-segments is-wrap" role="group" aria-label="书架布局">
            {SHELF_LAYOUTS.map(([key, label]) =>
              <button key={key} type="button" aria-pressed={layout === key} className={layout === key ? 'active' : ''} onClick={() => { changeLayout(key); setMenuOpen(false); }}>{label}</button>)}
          </div>
        </section>
      </ActionsMenu>
    </div>
    <input ref={fileInput} className="shelf-file-input" type="file" multiple accept={SUPPORTED_FORMATS.map(ext => '.' + ext).join(',')} onChange={e => {
      const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) onImport(files);
    }} />
    <div className="shelf-categories" aria-label="分类">
      <button type="button" aria-pressed={activeRootId === 'all'} className={activeRootId === 'all' ? 'active' : ''} onClick={() => setCollectionId('all')}>全部</button>
      {rootCategories.map(collection =>
        <button key={collection.id} type="button" aria-pressed={activeRootId === collection.id} className={activeRootId === collection.id ? 'active' : ''} onClick={() => setCollectionId(collection.id)}>{collection.name}</button>)}
    </div>
    <div className="shelf-search-row">
      <label className="shelf-search"><Icon name="search" size={18} /><input className="search" aria-label="搜索书名或作者" value={query} onChange={e => setQuery(e.target.value)} placeholder={`搜索 ${scopedBooks.length} 本书`} /></label>
    </div>
    {collectionId !== 'all' && <nav className="category-path" aria-label="分类路径">
      <button type="button" onClick={() => setCollectionId('all')}>全部</button>
      {activePath.map((collection, index) =>
        <span key={collection.id}><span aria-hidden="true">/</span><button type="button" onClick={() => setCollectionId(collection.id)} aria-current={index === activePath.length - 1 ? 'page' : undefined}>{collection.name}</button></span>)}
    </nav>}
    {mixedItems.length > 0 && <div className="book-grid shelf-mixed-grid">
      {mixedItems.slice(0, renderLimit).map(item => {
        if (item.kind === 'book') return renderBookCard(item.book);
        const { collection, count, preview } = item;
        const slots = [...preview, ...Array(Math.max(0, 4 - preview.length)).fill(null)];
        return <article className="category-card" key={`folder-${collection.id}`} data-category-id={collection.id}
          onPointerDown={event => beginCategoryPress(collection, event)}
          onPointerMove={moveLongPress}
          onPointerUp={clearLongPress}
          onPointerCancel={clearLongPress}
          onPointerLeave={clearLongPress}
          onClickCapture={event => {
            if (longPress.current.fired) {
              event.preventDefault();
              event.stopPropagation();
              longPress.current.fired = false;
            }
          }}
          onContextMenu={event => {
            event.preventDefault();
            clearLongPress();
            if (longPress.current.pointerType === 'touch') {
              longPress.current.fired = true;
              armLongPressReleaseGuard();
            }
            setCategoryMenu(collection);
          }}>
          <button type="button" className="category-main" onClick={() => setCollectionId(collection.id)} aria-label={`打开分类：${collection.name}`}>
            <span className="category-covers" aria-hidden="true">{slots.map((book, index) => book
              ? <span className="category-cover" key={book.id}>{book.cover ? <img src={book.cover} alt="" loading="lazy" decoding="async" /> : <span>{displayTitle(book).slice(0, 1)}</span>}</span>
              : <span className="category-cover is-empty" key={`empty-${index}`} />)}</span>
          </button>
          <div className="category-meta">
            <h3><button type="button" onClick={() => setCollectionId(collection.id)}>{collection.name}</button></h3>
            <div className="category-count-row"><span>共 {count} 本</span></div>
          </div>
        </article>;
      })}
    </div>}
    {mixedItems.length > renderLimit && <div className="shelf-load-more"><button ref={loadMoreRef} type="button" className="secondary" onClick={loadMore}>加载更多（已显示 {Math.min(renderLimit, mixedItems.length)} / {mixedItems.length}）</button></div>}
    {!mixedItems.length ? <div className="empty-state"><h3>{!books.length ? '书架还是空的' : searching ? '没有符合条件的书' : '这个分类还是空的'}</h3><p>{!books.length ? '支持 EPUB、PDF、TXT、MOBI、AZW3、FB2、CBZ，导入一本书开始阅读。' : searching ? '试试其他书名或筛选条件。' : '可以通过书架操作菜单导入书籍或创建分类。'}</p></div> : null}
    {scopedBooks.length > 0 && <div className="shelf-total">共 {scopedBooks.length} 本书籍</div>}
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
        <CustomSelect label="归属分类" value={editing.book.collectionId || ''} options={[
          { value: '', label: '未分类' }, ...categoryOptions,
        ]} onChange={async value => {
          const id = value || undefined;
          try { await setBookCollection(editing.book.id, id); setEditing({ ...editing, book: { ...editing.book, collectionId: id } }); await reload(); }
          catch { notify('无法保存分类'); }
        }} />
        <button type="button" className="danger-link" onClick={() => purge(editing.book)}>删除书籍…</button>
      </div>
    </div>}
    {cardMenu && <Sheet title="书籍操作" onClose={() => setCardMenu(null)}>
      <p className="sheet-book-name">《{displayTitle(cardMenu)}》</p>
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
            label: '移动到分类', hint: '选择分类或子分类', icon: <Icon name="folder" size={18} />,
            onSelect: () => setMovingBook(cardMenu),
          },
          {
            label: cardMenu.status === 'finished' ? '标为在读' : '标为已读', hint: '更新书架阅读状态', icon: <Icon name="check" size={18} />,
            onSelect: () => { void setBookStatus(cardMenu.id, cardMenu.status === 'finished' ? 'reading' : 'finished').then(reload); },
          },
          ...(cardMenu.rereading ? [{
            label: '退出二刷', hint: '恢复开始二刷前的阅读进度', icon: <Icon name="back" size={18} />,
            onSelect: () => { void exitReread(cardMenu.id).then(async () => { setCardMenu(null); notify('已恢复原来进度'); await reload(); }).catch(() => notify('无法退出二刷')); },
          }] : []),
          {
            label: '阅读档案', hint: '这本书的阅读时长、字数和进度', icon: <Icon name="stats" size={18} />,
            onSelect: () => { setCardMenu(null); onReadingArchive(cardMenu); },
          },
          {
            label: '删除书籍', hint: '选择仅删本机缓存，或同时删除云端', icon: <Icon name="trash" size={18} />, danger: true,
            onSelect: () => void remove(cardMenu),
          },
        ],
      }]} />
    </Sheet>}
    {deleteTarget && <DeleteBookSheet book={deleteTarget} offline={offline} onClose={() => setDeleteTarget(null)} onConfirm={(mode, keepRecords) => void confirmDelete(mode, keepRecords)} />}
    {categoryMenu && <Sheet title="分类操作" onClose={() => setCategoryMenu(null)}>
      <p className="sheet-book-name">{categoryMenu.name}</p>
      <SheetSectionList onClose={() => setCategoryMenu(null)} sections={[{
        title: '分类',
        items: [
          { label: '打开分类', hint: '查看子分类和其中的书籍', icon: <Icon name="folder" size={18} />, onSelect: () => { setCollectionId(categoryMenu.id); setCategoryManagerOpen(false); } },
          { label: '新建子分类', hint: '在「' + categoryMenu.name + '」下创建子分类', icon: <Icon name="plus" size={18} />, onSelect: () => void newCategory(categoryMenu.id) },
          { label: '重命名分类', hint: '修改分类名称', icon: <Icon name="edit" size={18} />, onSelect: () => void renameCategory(categoryMenu) },
          { label: '删除分类', hint: '子分类会一并删除，书籍保留在书架', icon: <Icon name="trash" size={18} />, danger: true, onSelect: () => void removeCategory(categoryMenu) },
        ],
      }]} />
    </Sheet>}
    {categoryManagerOpen && <CategoryManager collections={collections} books={books}
      onClose={() => setCategoryManagerOpen(false)}
      onNewCategory={() => void newCategory()}
      onCategoryMenu={setCategoryMenu}
      onOpenCategory={id => { setCollectionId(id); setCategoryManagerOpen(false); }}
      onOpenShelfMenu={() => { setCategoryManagerOpen(false); setMenuOpen(true); }} />}
    {movingBook && <CategoryPicker collections={collections} books={books} selectedId={movingBook.collectionId}
      bookTitle={displayTitle(movingBook)} onClose={() => setMovingBook(null)} onSelect={id => void moveBookToCategory(id)} />}
    {dragging && <div className="drop-overlay" aria-hidden="true"><div className="drop-card"><Icon name="download" size={30} /><strong>松开以导入书籍</strong><small>支持 EPUB、PDF、TXT、MOBI、AZW3、FB2、CBZ</small></div></div>}
  </section>;
}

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

type AccountPanel = 'data' | 'security' | 'devices' | 'about' | null;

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

function Account({ user, guest, offline, books, syncState, onSync, onSettings, onStorage, onAdmin, onChangePassword, onSignOut, onLogin, notify, onDeleteAccount }: {
  user: UserInfo | null; guest: boolean; offline: boolean; books: Book[]; syncState: SyncState; onSync: () => void;
  onSettings: (section: SettingsSection) => void; onStorage: () => void; onAdmin: () => void; onChangePassword: () => void; onSignOut: () => void; onLogin: () => void;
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

    <h2 className="section-label">阅读</h2>
    <div className="account-list">
      <button type="button" className="account-row" aria-label="阅读目标" onClick={() => onSettings('goals')}>
        <span className="row-icon"><Icon name="target" size={18} /></span>
        <span className="row-text"><strong>阅读目标</strong><small>每日分钟、每周天数和每年读完书籍</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
      <button type="button" className="account-row" aria-label="阅读偏好" onClick={() => onSettings('preferences')}>
        <span className="row-icon"><Icon name="settings" size={18} /></span>
        <span className="row-text"><strong>阅读偏好</strong><small>书名来源与阅读计时</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
      <button type="button" className="account-row" aria-label="字体管理" onClick={() => onSettings('fonts')}>
        <span className="row-icon"><Icon name="book" size={18} /></span>
        <span className="row-text"><strong>字体管理</strong><small>界面字体、导入与删除自定义字体</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
    </div>

    <h2 className="section-label">数据</h2>
    <div className="account-list">
      <button type="button" className="account-row" aria-label="存储与缓存" onClick={onStorage}>
        <span className="row-icon"><Icon name="storage" size={18} /></span>
        <span className="row-text"><strong>存储与缓存</strong><small>查看按用户分类的数据目录和占用</small></span>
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

    <h2 className="section-label">关于</h2>
    <div className="account-list">
      <button type="button" className="account-row" aria-label="关于 iRead" onClick={() => setPanel('about')}>
        <span className="row-icon"><Icon name="info" size={18} /></span>
        <span className="row-text"><strong>关于 iRead</strong><small>软件简介、版本号和检查更新</small></span>
        <span className="chevron"><Icon name="chevron" size={18} /></span>
      </button>
    </div>

    {panel === 'data' && <Sheet title="数据与备份" onClose={closePanel}>
      <SheetSectionList sections={[{ title: '本机与备份', items: dataItems }]} onClose={closePanel} />
    </Sheet>}
    {panel === 'security' && <Sheet title="账号与安全" onClose={closePanel}>
      <SheetSectionList sections={[{ title: `账号：${user?.username ?? ''}`, items: securityItems }]} onClose={closePanel} />
    </Sheet>}
    {panel === 'devices' && <DeviceSessionsSheet onClose={closePanel} notify={notify} />}
    {panel === 'about' && <AboutSheet onClose={closePanel} />}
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
type CustomSelectionView = {
  rects: { left: number; top: number; width: number; height: number }[];
  start: { x: number; y: number };
  end: { x: number; y: number };
};

function selectionViewForRange(range: Range, doc: Document): CustomSelectionView | null {
  const raw = Array.from(range.getClientRects()).filter(rect => rect.width > 0.5 && rect.height > 0.5);
  if (!raw.length) return null;
  const frame = doc.defaultView?.frameElement as HTMLElement | null;
  const frameRect = frame?.getBoundingClientRect();
  const scale = frameRect && doc.documentElement.clientWidth
    ? frameRect.width / doc.documentElement.clientWidth : 1;
  const rects = raw.map(rect => ({
    left: (frameRect?.left ?? 0) + rect.left * scale,
    top: (frameRect?.top ?? 0) + rect.top * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  }));
  const first = rects[0], last = rects[rects.length - 1];
  return {
    rects,
    start: { x: first.left, y: first.top },
    end: { x: last.left + last.width, y: last.top + last.height },
  };
}

function caretRangeAtPoint(doc: Document, x: number, y: number, root: Element): Range | null {
  const point = (doc as Document & { caretRangeFromPoint?(x: number, y: number): Range | null })
    .caretRangeFromPoint?.(x, y);
  if (!point || !root.contains(point.startContainer)) return null;
  return point;
}

function wordRangeAtPoint(doc: Document, x: number, y: number, root: Element): Range | null {
  const caret = caretRangeAtPoint(doc, x, y, root);
  if (!caret || caret.startContainer.nodeType !== 3) return null;
  const node = caret.startContainer as Text;
  const text = node.data;
  const offset = Math.max(0, Math.min(text.length, caret.startOffset));
  if (!text.trim()) return null;
  let start = offset, end = offset;
  try {
    const segments = Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text));
    const at = segments.find(item => offset >= item.index && offset < item.index + item.segment.length)
      ?? segments.find(item => offset === item.index + item.segment.length);
    const word = at?.isWordLike ? at
      : (at ? segments.slice(segments.indexOf(at)).find(item => item.isWordLike) : undefined);
    if (word) { start = word.index; end = start + word.segment.length; }
  } catch { /* older WebView: fall through to the simple word scan */ }
  if (start === end) {
    if (!/[\p{L}\p{N}]/u.test(text[offset] ?? '')) return null;
    start = offset;
    while (start > 0 && /[\p{L}\p{N}]/u.test(text[start - 1])) start--;
    end = offset;
    while (end < text.length && /[\p{L}\p{N}]/u.test(text[end])) end++;
  }
  if (end <= start) return null;
  const range = doc.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
}

function markLargeImagePage(doc: Document) {
  const media = Array.from(doc.querySelectorAll('img, svg')).filter(el => {
    const rect = el.getBoundingClientRect();
    if (rect.width > 120 && rect.height > 120) return true;
    if (el.tagName.toLowerCase() === 'img') {
      return (el as HTMLImageElement).naturalWidth > 300 || (el as HTMLImageElement).naturalHeight > 300;
    }
    const viewBox = el.getAttribute('viewBox')?.split(/[\s,]+/).map(Number) ?? [];
    return (Number(el.getAttribute('width')) > 300) || (Number(el.getAttribute('height')) > 300)
      || (viewBox.length === 4 && (viewBox[2] > 300 || viewBox[3] > 300));
  });
  if (!media.length) return;
  const text = (doc.body?.innerText || '').replace(/\s+/g, ' ').trim();
  const title = doc.title || '';
  const cover = /cover|封面/i.test(title) || /cover|封面/i.test(text.slice(0, 40));
  if (cover || text.length === 0) {
    doc.documentElement.classList.add('iread-cover-page');
  } else {
    // The chapter head image may be the direct first child of <body>, or it
    // may sit inside a chapter wrapper (<div><img/><h2/>...</div>). Treat the
    // leading large image as a bleed image as long as no visible text comes
    // before it; the following heading/paragraphs must not be shifted.
    const firstMedia = media[0];
    let textBefore = false;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (firstMedia.contains(node)) continue;
      if (!node.nodeValue?.replace(/[\s\u200B-\u200D\uFEFF]/g, '')) continue;
      if (!(node.compareDocumentPosition(firstMedia) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      let parent = node.parentElement;
      let visible = true;
      while (parent && parent !== doc.body) {
        const style = doc.defaultView?.getComputedStyle(parent);
        if (style?.display === 'none' || style?.visibility === 'hidden') { visible = false; break; }
        parent = parent.parentElement;
      }
      if (visible) { textBefore = true; break; }
    }
    if (!textBefore) {
      const alreadyMarked = firstMedia.classList.contains('iread-bleed-image');
      firstMedia.classList.add('iread-bleed-image');
      const bleedImage = firstMedia as HTMLElement;
      bleedImage.style.setProperty('max-width', 'none', 'important');
      // Foliate writes an inline max-width on images whenever it re-renders.
      // Keep this image at its full-bleed width even after later layout passes.
      if (!alreadyMarked) new MutationObserver(() => {
        if (bleedImage.style.getPropertyValue('max-width') !== 'none') {
          bleedImage.style.setProperty('max-width', 'none', 'important');
        }
      }).observe(bleedImage, { attributes: true, attributeFilter: ['style'] });
      doc.documentElement.classList.add('iread-bleed-header');
    }
    // Volume/title pages keep the book's own Duokan-style layout instead of
    // being forced into the single-cover-image flex layout.
    if (text.length <= 120) doc.documentElement.classList.add('iread-preserve-layout');
  }
}

const EDGE_BACK_ZONE = 28;

/** Swallow the browser's left-edge back gesture so Android's native slide
 * animation cannot play over the app's own reader close transition. The
 * normal history Back path is then run programmatically on release. */
function installEdgeBackGesture(
  doc: Document,
  shouldHandle: () => boolean,
  onBack: () => void,
  signal: AbortSignal,
) {
  let touchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let intercepted = false;
  let enough = false;
  const findTouch = (list: TouchList) => {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].identifier === touchId) return list[i];
    }
    return null;
  };
  const reset = () => {
    touchId = null;
    intercepted = false;
    enough = false;
  };
  const onStart = (event: TouchEvent) => {
    if (event.touches.length !== 1 || touchId !== null || !shouldHandle()) return;
    const touch = event.touches[0];
    // Only the left edge going right is the Android back gesture. Page-turn
    // swipes elsewhere (and vertical scrolling from the edge) stay untouched.
    if (touch.clientX < 0 || touch.clientX > EDGE_BACK_ZONE) return;
    touchId = touch.identifier;
    startX = touch.clientX;
    startY = touch.clientY;
  };
  const onMove = (event: TouchEvent) => {
    if (touchId === null) return;
    const touch = findTouch(event.changedTouches);
    if (!touch) return;
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    if (dy > 10 && dy > Math.abs(dx)) { reset(); return; }
    if (dx <= 6 || dx <= Math.abs(dy) * 1.2) return;
    intercepted = true;
    enough = enough || dx > 44;
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onEnd = (event: TouchEvent) => {
    if (touchId === null) return;
    const touch = findTouch(event.changedTouches);
    const wasIntercepted = intercepted;
    const shouldBack = enough && shouldHandle();
    reset();
    if (!touch || !wasIntercepted) return;
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
    if (shouldBack) onBack();
  };
  const onCancel = () => reset();
  doc.addEventListener('touchstart', onStart, { capture: true, passive: false, signal });
  doc.addEventListener('touchmove', onMove, { capture: true, passive: false, signal });
  doc.addEventListener('touchend', onEnd, { capture: true, passive: false, signal });
  doc.addEventListener('touchcancel', onCancel, { capture: true, passive: false, signal });
}

type TocMetaInfo = { chars: number | null; page: number | null };
type TocMetaMap = Record<string, TocMetaInfo>;

function chapterCountLabel(chars: number): string {
  if (chars >= 10000) return `${(chars / 10000).toFixed(chars >= 100000 ? 0 : 1)} 万字`;
  return `${formatCount(chars)} 字`;
}

function Contents({ items, current, jump, meta = {} }: {
  items: TocItem[]; current: string; jump: (href: string) => void; meta?: TocMetaMap;
}) {
  return <ul className="reader-toc">{items.map((item, i) => {
    const info = item.href ? meta[item.href] : undefined;
    const metaText = info
      ? `${info.chars == null ? '—' : chapterCountLabel(info.chars)} · ${info.page == null ? '—' : `P${info.page}`}`
      : '';
    return <li key={i}>
      {item.href
        ? <button type="button" onClick={() => jump(item.href!)} aria-current={current === item.href ? 'location' : undefined} aria-label={item.label || '未命名章节'}>
          <span className="reader-toc-label">{item.label || '未命名章节'}</span>
          {metaText && <span className="reader-toc-meta" aria-hidden="true">{metaText}</span>}
        </button>
        : <span className="reader-toc-static"><span>{item.label}</span>{metaText && <span className="reader-toc-meta">{metaText}</span>}</span>}
      {!!item.subitems?.length && <Contents items={item.subitems} current={current} jump={jump} meta={meta} />}
    </li>;
  })}</ul>;
}

function isFootnoteReference(a: Element) {
  const types = new Set((a.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || a.getAttribute('epub:type') || '').split(/\s+/).filter(Boolean));
  const roles = new Set((a.getAttribute('role') || '').split(/\s+/).filter(Boolean));
  if (['biblioref', 'glossref', 'noteref'].some(t => types.has(t))
    || ['doc-biblioref', 'doc-glossref', 'doc-noteref'].some(r => roles.has(r))) return true;
  const isSuper = (el: Element | null) => {
    if (!el) return false;
    if (el.matches('sup')) return true;
    const vertical = el.ownerDocument.defaultView?.getComputedStyle(el).verticalAlign || '';
    return vertical === 'super' || vertical === 'top' || vertical === 'text-top' || /^\d/.test(vertical);
  };
  return isSuper(a) || (a.children.length === 1 && isSuper(a.children[0])) || isSuper(a.parentElement);
}

type FoliateView = HTMLElement & SearchView & {
  book: {
    toc?: TocItem[];
    destroy?(): void | Promise<void>;
    resolveHref?(href: string): { index: number; anchor(doc: Document): Element | Range | null } | null;
    sections?: { load?(): Promise<{ src: string; onZoom(options: { doc: Document; scale: number }): unknown }>; createDocument?(): Promise<Document> }[];
  };
  isFixedLayout: boolean;
  renderer: HTMLElement & { setStyles?(css: string): void; getContents?(): { doc?: Document; index?: number }[]; size?: number; page?: number; start?: number };
  resolveNavigation(target: string): { index: number } | undefined;
  lastLocation?: { location?: { current?: number; total?: number } };
  addAnnotation(mark: TextMark): Promise<unknown>;
  deleteAnnotation(mark: TextMark): Promise<unknown>;
  open(file: File | RemoteRangeFile): Promise<void>;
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

function readerThemeFor(book: Book, settings: ReaderSettings): ReaderSettings['theme'] {
  return book.readerTheme && book.readerTheme !== 'inherit' ? book.readerTheme : settings.theme;
}

function applyTxtAppearance(pre: HTMLPreElement, settings: ReaderSettings) {
  pre.style.fontSize = `${settings.fontSize}px`;
  pre.style.lineHeight = String(settings.lineHeight);
  pre.style.fontFamily = fontStack(settings.fontFamily);
  pre.style.textAlign = settings.justify ? 'justify' : 'start';
  pre.style.fontWeight = String(settings.fontWeight);
  pre.style.setProperty('--reader-margin', `${settings.margin}px`);
  pre.style.setProperty('--reader-margin-top', `${settings.marginTop}px`);
  pre.style.setProperty('--reader-margin-bottom', `${settings.marginBottom}px`);
  pre.style.hyphens = settings.hyphenate ? 'auto' : 'manual';
  pre.style.textAlignLast = 'start';
  pre.style.textIndent = settings.indent ? '2em' : '0';
}

async function applyFoliateAppearance(el: FoliateView, settings: ReaderSettings) {
  const eink = settings.eink || settings.theme === 'eink';
  const flow = eink ? 'paginated' : settings.flow;
  el.renderer.setAttribute('flow', flow);
  // The page frame fills the screen; the reading margin is applied inside the
  // page content, so page-turn animation clips at the screen edge, not early.
  el.renderer.setAttribute('gap', '0%');
  el.renderer.setAttribute('margin', pageChromeConfigured(settings) ? `${pageChromeMargin(window.innerWidth)}px` : '0px');
  el.renderer.setAttribute('max-inline-size', '100vw');
  // Reflowable books use one page in portrait and a two-page spread in landscape.
  el.renderer.setAttribute('max-column-count', String(eink ? 1 : window.innerWidth > window.innerHeight ? 2 : 1));
  el.renderer.toggleAttribute('animated', settings.pageTurnAnimation && !eink);
  const customFont = isCustomFontFamily(settings.fontFamily) ? settings.fontFamily : '';
  if (customFont) await ensureFontReady(customFont).catch(() => undefined);
  const faceCss = customFont ? await fontFaceCss(customFont).catch(() => '') : '';
  const font = customFont || (['serif', 'sans-serif', 'system-ui'].includes(settings.fontFamily) ? settings.fontFamily : 'serif');
  const dark = settings.theme === 'night' || settings.theme === 'oled';
  const readerBg = dark ? '#181818' : eink ? '#ffffff' : settings.theme === 'sepia' ? '#f5eee2' : '#ffffff';
  const readerFg = dark ? '#e6e6e6' : settings.theme === 'sepia' ? '#3a3328' : '#1f1f1f';
  const accent = getComputedStyle(el).getPropertyValue('--accent').trim() || '#0066cc';
  const selectionBg = `color-mix(in srgb, ${accent} 28%, transparent)`;
  const customTouch = window.matchMedia('(pointer: coarse)').matches;
  const headBand = !el.isFixedLayout && flow === 'paginated' && pageChromeSectionConfigured(settings, 'pageHeader')
    ? pageChromeMargin(window.innerWidth) : 0;
  const bleedTop = settings.marginTop + headBand;
  const selectionCss = customTouch
    ? 'html, body, * { -webkit-user-select: none !important; user-select: none !important; -webkit-touch-callout: none !important; } *::selection { background: transparent !important; }'
    : `*::selection { background: ${selectionBg} !important; color: inherit !important; }`;
  const imageMaxHeight = Math.max(80, (el.clientHeight || window.innerHeight) - settings.marginTop - settings.marginBottom - 8);
  const imageCss = `img, svg { max-width: 100% !important; max-height: ${imageMaxHeight}px !important; height: auto !important; object-fit: contain !important; } img { display: block !important; margin-left: auto !important; margin-right: auto !important; break-inside: avoid !important; page-break-inside: avoid !important; } figure { max-width: 100% !important; margin-left: auto !important; margin-right: auto !important; }`;
  const coverCss = `html.iread-cover-page, html.iread-cover-page body { height: 100% !important; } html.iread-cover-page body { display: flex !important; align-items: center !important; justify-content: center !important; overflow: hidden !important; margin: 0 !important; padding: 0 !important; } html.iread-cover-page body > div, html.iread-cover-page body > p, html.iread-cover-page body > figure, html.iread-cover-page body > section { width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; display: flex !important; align-items: center !important; justify-content: center !important; } html.iread-cover-page img, html.iread-cover-page svg { width: auto !important; height: auto !important; max-width: 100% !important; max-height: 100% !important; object-fit: contain !important; }`;
  const bleedCss = `html.iread-bleed-header .iread-bleed-image { margin-top: -${bleedTop}px !important; margin-left: -${settings.margin}px !important; margin-right: -${settings.margin}px !important; width: calc(100% + ${settings.margin * 2}px) !important; max-width: none !important; padding: 0 !important; } html.iread-bleed-header .iread-bleed-image img, html.iread-bleed-header .iread-bleed-image svg { width: 100% !important; max-width: 100% !important; height: auto !important; object-fit: contain !important; }`;
  el.renderer.setStyles?.(`${faceCss} html, body { background: ${readerBg} !important; color: ${readerFg} !important; touch-action: pan-x pan-y !important; overscroll-behavior-x: none !important; overscroll-behavior-y: none !important; } body { padding: ${settings.marginTop}px ${settings.margin}px ${settings.marginBottom}px !important; box-sizing: border-box !important; } html:not(.iread-preserve-layout) p { margin-top: 0 !important; margin-bottom: ${settings.paragraphSpacing}em !important; } ${selectionCss} ${imageCss} ${coverCss} ${bleedCss} html:not(.iread-preserve-layout) body, html:not(.iread-preserve-layout) p { font-family: ${fontStack(font)} !important; font-size: ${settings.fontSize}px !important; line-height: ${settings.lineHeight} !important; font-weight: ${settings.fontWeight} !important; text-align: ${settings.justify ? 'justify' : 'start'} !important; hyphens: ${settings.hyphenate ? 'auto' : 'manual'} !important; text-indent: ${settings.indent ? '2em' : '0'} !important; }`);
  const contents = el.renderer.getContents?.() as { doc?: Document }[] | undefined;
  el.renderer.toggleAttribute('head-overlay', !!(
    !el.isFixedLayout && flow === 'paginated'
    && contents?.some(content => content.doc?.documentElement.classList.contains('iread-bleed-header'))
  ));
}

type ReaderPanel = 'toc' | 'notes' | 'progress' | 'display' | 'more' | 'search' | 'compose' | null;
type ReaderTab = Exclude<ReaderPanel, null | 'search' | 'compose'>;

const READER_TABS: [ReaderTab, string][] = [
  ['toc', '目录'], ['notes', '笔记'], ['progress', '进度'], ['display', '显示'], ['more', '更多设置'],
];
const READER_THEMES: [ReaderSettings['theme'], string][] = [
  ['paper', '纸张'], ['sepia', '暖棕'], ['night', '夜间'], ['oled', '纯黑'], ['eink', '墨水屏'],
];

type ChapterTracker = {
  mode: 'txt' | 'sections' | 'none';
  current: string;
  completed: Set<string>;
  counts: Map<string, number>;
  tracking: boolean;
};

function formatDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60));
  if (minutes < 1) return '不到 1 分钟';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours > 0) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  return `${minutes} 分钟`;
}

function Reader({ book, settings, fonts, onClose, anchor, onSettings, closing = false, onReady }: {
  book: Book; settings: ReaderSettings; fonts: FontEntry[]; onClose: () => void; anchor?: { cfi?: string; fraction?: number; locator?: PdfLocator };
  onSettings: (patch: Partial<ReaderSettings>) => void;
  closing?: boolean;
  onReady?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<FoliateView | null>(null);
  const textView = useRef<HTMLPreElement | null>(null);
  const txtScrollRef = useRef<HTMLDivElement | null>(null);
  const txtHeaderRef = useRef<HTMLDivElement | null>(null);
  const txtFooterRef = useRef<HTMLDivElement | null>(null);
  const chromeRef = useRef<PageChromeSnapshot>(pageChromeSnapshot(['', '', ''], ['', '', ''], false, false));
  const headerVisibleRef = useRef(false);
  const footerVisibleRef = useRef(false);
  // Jump target requested when opening from "我的笔记"; applied once after the book is ready.
  const initialAnchor = useRef(anchor);
  const location = useRef('');
  const currentDoc = useRef<Document | null>(null);
  const marks = useRef<Annotation[]>([]);
  const chapter = useRef('');
  const selection = useRef<SelectionQuote | null>(null);
  const customRange = useRef<{ range: Range; doc: Document; index: number } | null>(null);
  const pending = useRef(Promise.resolve());
  const shortcut = useRef<(event: KeyboardEvent) => void>(() => {});
  const [ready, setReady] = useState(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => { if (ready) onReadyRef.current?.(); }, [ready]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(0);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [timeEstimate, setTimeEstimate] = useState<{ read: number; remaining: number | null } | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [noteText, setNoteText] = useState('');
  const [footnotePopup, setFootnotePopup] = useState<{ marker: string; text: string; x: number; y: number } | null>(null);
  const [panel, setPanel] = useState<ReaderPanel>(null);
  const [lastPanel, setLastPanel] = useState<Exclude<ReaderPanel, null | 'search' | 'compose'>>('display');
  const [moreOpen, setMoreOpen] = useState(false);
  const backdropGuardRef = useRef(0);
  const [bookTheme, setBookTheme] = useState<ReaderSettings['theme'] | 'inherit'>(book.readerTheme ?? 'inherit');
  const [fullscreenActive, setFullscreenActive] = useState(() => !!document.fullscreenElement);
  const chromeHidden = panel === null;
  const immersiveFullscreen = settings.fullscreenMode === 'immersive'
    || (settings.fullscreenMode === 'auto' && window.matchMedia('(pointer: coarse)').matches);
  const toggleChromeRef = useRef<() => void>(() => {});
  const closingRef = useRef(false);
  useEffect(() => {
    const onFullscreenChange = () => {
      const active = !!document.fullscreenElement;
      setFullscreenActive(active);
      if (active) {
        setPanel(null);
        setMoreOpen(false);
        window.setTimeout(() => window.focus(), 250);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);
  useEffect(() => {
    if (!footnotePopup) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.footnote-popover')) return;
      setFootnotePopup(null);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [footnotePopup]);
  useEffect(() => { if (panel === null) setMoreOpen(false); }, [panel]);
  const toggleFullscreen = async () => {
    if (immersiveFullscreen) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      setPanel(null);
      setMoreOpen(false);
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } catch { /* Fullscreen is unavailable in this browser and may be blocked outside a user gesture. */ }
  };
  const [toc, setToc] = useState<TocItem[]>([]);
  const [currentHref, setCurrentHref] = useState('');
  const [chapterLabel, setChapterLabel] = useState('');
  const [sectionInfo, setSectionInfo] = useState<{ current: number; total: number } | null>(null);
  const [fixedLayout, setFixedLayout] = useState(false);
  const [pageHeaderCovered, setPageHeaderCovered] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [quote, setQuote] = useState<SelectionQuote | null>(null);
  const [selectionView, setSelectionView] = useState<CustomSelectionView | null>(null);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [inkColor, setInkColor] = useState<string>('gold');
  const [speaking, setSpeaking] = useState(false);
  const [menuNotice, setMenuNotice] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [battery, setBattery] = useState<{ level: number; charging: boolean } | null>(null);
  const [txtPages, setTxtPages] = useState<{ current: number; total: number } | null>(null);
  const [chapterIndex, setChapterIndex] = useState<BookChapterIndex | null>(null);
  const [locationPages, setLocationPages] = useState<number | null>(null);
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
  const scanned = useRef(0);
  const jumpGuardRef = useRef(0);
  const countWordsRef = useRef(book.status !== 'finished' || !!book.rereading);
  countWordsRef.current = book.status !== 'finished' || !!book.rereading;
  const chapterTracker = useRef<ChapterTracker>({ mode: 'none', current: '', completed: new Set(), counts: new Map(), tracking: false });
  const resetChapterTracker = useCallback((mode: ChapterTracker['mode']) => {
    scanned.current = 0;
    chapterTracker.current = { mode, current: '', completed: new Set(), counts: new Map(), tracking: false };
  }, []);

  const finishChapter = useCallback((key: string) => {
    const tracker = chapterTracker.current;
    if (!key || tracker.completed.has(key)) return;
    if (!countWordsRef.current || jumpGuardRef.current > performance.now()) return;
    const chars = tracker.counts.get(key) ?? 0;
    if (chars <= 0) return;
    tracker.completed.add(key);
    scanned.current += Math.round(chars);
  }, []);

  const enterChapter = useCallback((key: string) => {
    const tracker = chapterTracker.current;
    if (!tracker.current) { tracker.current = key; return; }
    if (tracker.current === key) return;
    if (tracker.tracking) finishChapter(tracker.current);
    tracker.current = key;
  }, [finishChapter]);

  const searchLocator = useRef<PdfLocator | null>(null);
  const effectiveTheme = bookTheme !== 'inherit' ? bookTheme : settings.theme;
  const effectiveEink = settings.eink || effectiveTheme === 'eink';
  useEffect(() => { applyReaderStatusBarColor(effectiveTheme, effectiveEink); }, [effectiveTheme, effectiveEink]);
  const appearanceRef = useRef<ReaderSettings>({ ...settings, theme: effectiveTheme, eink: effectiveEink });
  appearanceRef.current = { ...settings, theme: effectiveTheme, eink: effectiveEink };
  const pageRef = useRef<HTMLDivElement>(null);
  const pageTurnLockRef = useRef(false);
  const turnPage = async (direction: 'next' | 'prev', action: () => Promise<unknown>) => {
    const current = appearanceRef.current;
    if (pageTurnLockRef.current) return;
    if (!current.pageTurnAnimation || current.flow === 'scrolled' || current.eink
      || view.current?.isFixedLayout || !pageRef.current) {
      await action();
      return;
    }
    const page = pageRef.current;
    const outTo = direction === 'next' ? 'translateX(-100%)' : 'translateX(100%)';
    const enterFrom = direction === 'next' ? 'translateX(100%)' : 'translateX(-100%)';
    let out: Animation | null = null;
    pageTurnLockRef.current = true;
    try {
      out = page.animate([
        { transform: 'translateX(0)' },
        { transform: outTo },
      ], { duration: 150, easing: 'ease-in', fill: 'forwards' });
      await out.finished.catch(() => undefined);
      const renderer = view.current?.renderer;
      const wasAnimated = renderer?.hasAttribute('animated') ?? false;
      renderer?.removeAttribute('animated');
      try { await action(); }
      finally { if (wasAnimated) renderer?.setAttribute('animated', ''); }
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      page.style.transform = enterFrom;
      out.cancel();
      out = null;
      const enter = page.animate([
        { transform: enterFrom },
        { transform: 'translateX(0)' },
      ], { duration: 150, easing: 'ease-out' });
      await enter.finished.catch(() => undefined);
      enter.cancel();
    } finally {
      out?.cancel();
      page.style.transform = '';
      pageTurnLockRef.current = false;
    }
  };
  const refreshPdfMarks = (list = marks.current) => {
    const current = appearanceRef.current;
    const dark = current.theme === 'night' || current.theme === 'oled';
    const eink = current.eink || current.theme === 'eink';
    for (const content of view.current?.renderer.getContents?.() ?? []) {
      if (content.doc) paintPdfMarks(content.doc, list, dark, eink, searchLocator.current);
    }
  };
  const clock = useReadingClock(book.id, ready && !panel && !speaking && !closing, settings.idleTimeout, () => scanned.current);
  const { interact } = clock;
  useEffect(() => {
    if (!ready || panel !== 'progress') return;
    let cancelled = false;
    void (async () => {
      try { await clock.finish(); } catch { /* the estimate can still use the saved sessions */ }
      const sessions = await db.sessions.where('bookId').equals(book.id).toArray();
      if (cancelled) return;
      let read = 0, chars = 0, charsSeconds = 0;
      for (const session of sessions) {
        if (session.deleted) continue;
        read += session.activeSeconds || 0;
        if (isPlausibleReadingSpeed(session.chars, session.activeSeconds)) {
          chars += session.chars ?? 0;
          charsSeconds += session.activeSeconds;
        }
      }
      const totalChars = chapterIndex?.totalChars ?? book.totalChars;
      let remaining: number | null = null;
      if (progress >= 0.995) remaining = 0;
      else if (totalChars && charsSeconds > 0) remaining = ((1 - progress) * totalChars) / (chars / charsSeconds);
      else if (progress > 0 && read > 0) remaining = read * (1 - progress) / progress;
      setTimeEstimate({ read, remaining });
    })();
    return () => { cancelled = true; };
  }, [ready, panel, book.id, book.totalChars, chapterIndex?.totalChars, progress]);
  const changeQuote = (value: SelectionQuote | null) => {
    selection.current = value;
    setQuote(value);
    setSelectionCopied(false);
    if (!value) { customRange.current = null; setSelectionView(null); }
  };
  const customSelectionMode = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
  const applyCustomSelection = (range: Range, doc: Document, index: number) => {
    const text = range.toString();
    if (!text.trim()) return;
    let value: SelectionQuote;
    const pre = textView.current;
    if (pre) {
      const start = range.startContainer === pre ? 0 : range.startOffset;
      value = { text, cfi: textAnchor(start, start + text.length), chapter: chapter.current };
    } else {
      if (!view.current) return;
      if (view.current.isFixedLayout) {
        const locator = pdfLocatorFromRange(doc, range, index);
        if (!locator) return;
        value = { text, chapter: chapter.current, locator };
      } else {
        value = { cfi: view.current.getCFI(index, range), text, chapter: chapter.current };
      }
    }
    currentDoc.current = doc;
    selection.current = value;
    setQuote(value);
    setSelectionCopied(false);
    customRange.current = { range, doc, index };
    setSelectionView(selectionViewForRange(range, doc));
  };
  const copySelection = async () => {
    const text = selection.current?.text;
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error('clipboard unavailable');
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (!ok) return;
    }
    setSelectionCopied(true);
    window.setTimeout(() => setSelectionCopied(false), 1200);
  };
  const startCustomHandleDrag = (edge: 'start' | 'end', event: ReactPointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const move = (moveEvent: PointerEvent) => {
      const info = customRange.current;
      if (!info) return;
      const frame = info.doc.defaultView?.frameElement as HTMLElement | null;
      const frameRect = frame?.getBoundingClientRect();
      const scale = frameRect && info.doc.documentElement.clientWidth
        ? frameRect.width / info.doc.documentElement.clientWidth : 1;
      const x = frameRect ? (moveEvent.clientX - frameRect.left) / scale : moveEvent.clientX;
      const y = frameRect ? (moveEvent.clientY - frameRect.top) / scale : moveEvent.clientY;
      const root = textView.current ?? info.doc.body;
      const caret = caretRangeAtPoint(info.doc, x, y, root);
      if (!caret) return;
      let relation: number;
      try { relation = info.range.comparePoint(caret.startContainer, caret.startOffset); } catch { return; }
      if (edge === 'start' ? relation > 0 : relation < 0) return;
      const next = info.doc.createRange();
      if (edge === 'start') {
        next.setStart(caret.startContainer, caret.startOffset);
        next.setEnd(info.range.endContainer, info.range.endOffset);
      } else {
        next.setStart(info.range.startContainer, info.range.startOffset);
        next.setEnd(caret.startContainer, caret.startOffset);
      }
      if (next.collapsed) return;
      applyCustomSelection(next, info.doc, info.index);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };
  useEffect(() => {
    resetChapterTracker(book.format === 'txt' ? 'txt' : (book.format === 'pdf' || book.format === 'cbz' ? 'none' : 'sections'));
    const container = host.current!;
    const controller = new AbortController();
    const { signal } = controller;
    const edgeGuardedDocs = new WeakSet<Document>();
    const appearance = appearanceRef.current;
    setPageHeaderCovered(false);
    const persist = (fraction: number, cfi?: string, index?: number) => {
      if (signal.aborted || closingRef.current) return;
      const value = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
      location.current = cfi ?? '';
      setProgress(value);
      pending.current = pending.current.then(() => saveProgress(book.id, { fraction: value, percent: value, cfi, index }))
        .catch(() => { if (!signal.aborted) setError('无法保存阅读进度'); });
    };
    void (async () => {
      try {
        const [fileSource, saved, annotations, bookmarks, cachedChapterIndex] = await Promise.all([
          fetchBookSource(book, signal), getProgress(book.id),
          db.annotations.where('bookId').equals(book.id).filter(x => !x.deleted).toArray(),
          db.bookmarks.where('bookId').equals(book.id).filter(x => !x.deleted).toArray(),
          getChapterIndex(book.id),
        ]);
        if (signal.aborted) return;
        const cachedIndex = cachedChapterIndex && cachedChapterIndex.sha256 === book.sha256
          && cachedChapterIndex.version === CHAPTER_INDEX_VERSION ? cachedChapterIndex : null;
        marks.current = annotations;
        setAnnotations(annotations);
        setBookmarks(bookmarks);
        if (!fileSource) throw new Error('找不到书籍文件，请联网同步或重新导入');
        if (book.format !== 'txt' && cachedIndex) {
          setChapterIndex(cachedIndex);
          chapterTracker.current.counts = new Map(cachedIndex.chapters.map(entry => [
            `section:${entry.locator.section ?? entry.index}`, entry.chars,
          ]));
          if (book.totalChars !== cachedIndex.totalChars) void updateBookMeta(book.id, { totalChars: cachedIndex.totalChars }).catch(() => undefined);
        }
        if (book.format === 'txt') {
          const contents = decodeText(await fileSource.arrayBuffer());
          if (signal.aborted) return;
          const pre = document.createElement('pre');
          pre.className = 'txt-reader';
          pre.textContent = contents;
          applyTxtAppearance(pre, appearance);
          const scroll = document.createElement('div');
          scroll.className = 'txt-reader-scroll';
          const header = document.createElement('div');
          header.className = 'reader-page-header';
          header.setAttribute('aria-hidden', 'true');
          const footer = document.createElement('div');
          footer.className = 'reader-page-footer';
          footer.setAttribute('aria-hidden', 'true');
          scroll.append(header, pre, footer);
          txtScrollRef.current = scroll;
          txtHeaderRef.current = header;
          txtFooterRef.current = footer;
          if (isCustomFontFamily(appearance.fontFamily)) {
            const css = await fontFaceCss(appearance.fontFamily);
            const face = document.createElement('style');
            face.dataset.ireadFont = '1';
            face.textContent = css;
            container.replaceChildren(face, scroll);
          } else container.replaceChildren(scroll);
          const chapters = parseTxtChapters(contents);
          const index = cachedIndex ?? makeTxtChapterIndex(book.id, book.sha256, contents);
          chapterTracker.current.counts = new Map(index.chapters.map(entry => [
            `txt:${entry.locator.offset ?? 0}`, entry.chars,
          ]));
          setChapterIndex(index);
          if (!cachedIndex) void saveChapterIndex(index).catch(() => undefined);
          if (book.totalChars !== index.totalChars) void updateBookMeta(book.id, { totalChars: index.totalChars }).catch(() => undefined);
          setToc(chapters.map(ch => ({ label: ch.label, href: `txt:${ch.offset}` })));
          const syncChapter = (fraction: number, allowComplete = true) => {
            const ch = chapterAt(chapters, fraction, contents.length);
            const key = ch ? `txt:${ch.offset}` : 'txt:0';
            enterChapter(key);
            if (allowComplete && chapterTracker.current.tracking && fraction >= 0.995) finishChapter(key);
            if (ch) { chapter.current = ch.label; setChapterLabel(ch.label); setCurrentHref(`txt:${ch.offset}`); }
          };
          textView.current = pre;
          paintMarks(pre, marks.current);
          document.addEventListener('selectionchange', () => {
            const selected = selectedText(pre);
            if (selected) changeQuote(selected);
          }, { signal });
          let txtPress: { id: number; x: number; y: number; at: number } | null = null;
          let txtSuppressClick = false;
          let txtPopupDismissed = false;
          let txtLongPress: number | undefined;
          const cancelTxtLongPress = () => {
            if (txtLongPress) window.clearTimeout(txtLongPress);
            txtLongPress = undefined;
          };
          pre.addEventListener('pointerdown', (event) => {
            const hadPopup = !!document.querySelector('.footnote-popover');
            setFootnotePopup(null);
            const hadSelection = !!selection.current;
            changeQuote(null);
            CSS.highlights?.delete('iread-match');
            txtSuppressClick = hadSelection;
            txtPopupDismissed = hadPopup;
            cancelTxtLongPress();
            if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) { txtPress = null; return; }
            txtPress = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
            if (customSelectionMode && !(event.target as Element)?.closest?.('a[href], button, input, textarea, select')) {
              const x = event.clientX, y = event.clientY;
              txtLongPress = window.setTimeout(() => {
                txtLongPress = undefined;
                const range = wordRangeAtPoint(document, x, y, pre);
                if (!range) return;
                txtSuppressClick = true;
                applyCustomSelection(range, document, 0);
              }, 480);
            }
          }, { signal });
          pre.addEventListener('pointermove', (event) => {
            if (!txtPress || txtPress.id !== event.pointerId) return;
            if (Math.hypot(event.clientX - txtPress.x, event.clientY - txtPress.y) > 10) cancelTxtLongPress();
          }, { signal, passive: true });
          pre.addEventListener('pointerup', (event) => {
            const press = txtPress;
            txtPress = null;
            cancelTxtLongPress();
            if (!press || press.id !== event.pointerId) return;
            txtSuppressClick = txtSuppressClick || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12 || performance.now() - press.at > 650;
          }, { signal });
          pre.addEventListener('pointercancel', () => { cancelTxtLongPress(); txtPress = null; txtSuppressClick = true; }, { signal });
          scroll.addEventListener('click', (event) => {
            if (txtSuppressClick) { txtSuppressClick = false; return; }
            if (performance.now() < backdropGuardRef.current) return;
            const rect = scroll.getBoundingClientRect();
            const ratio = (event.clientX - rect.left) / rect.width;
            if (txtPopupDismissed) {
              txtPopupDismissed = false;
              if (ratio >= 0.3 && ratio <= 0.7) toggleChromeRef.current();
              return;
            }
            if (ratio >= 0.3 && ratio <= 0.7) { toggleChromeRef.current(); return; }
            if (!appearanceRef.current.tapToTurn || document.getSelection()?.toString().trim()) return;
            const metrics = txtScrollMetrics(scroll, pre, header, footer);
            if (ratio < 0.3) scroll.scrollTop -= metrics.viewportHeight * 0.9;
            else if (ratio > 0.7) scroll.scrollTop += metrics.viewportHeight * 0.9;
          }, { signal });
          const initialMetrics = txtScrollMetrics(scroll, pre, header, footer);
          scroll.scrollTop = (saved?.fraction ?? 0) * initialMetrics.range;
          const jumpTo = initialAnchor.current;
          if (jumpTo) {
            if (jumpTo.cfi) revealText(pre, jumpTo.cfi, jumpTo.fraction ?? saved?.fraction ?? 0, scroll, header.offsetHeight);
            else if (jumpTo.fraction != null) scroll.scrollTop = jumpTo.fraction * initialMetrics.range;
          }
          const initialFraction = Math.min(1, Math.max(0, scroll.scrollTop / Math.max(1, initialMetrics.range)));
          syncChapter(initialFraction, false);
          chapterTracker.current.tracking = true;
          setTxtPages({ current: Math.min(initialMetrics.pages, Math.floor(initialFraction * (initialMetrics.pages - 1)) + 1), total: initialMetrics.pages });
          setProgress(initialFraction);
          scroll.addEventListener('scroll', () => {
            const metrics = txtScrollMetrics(scroll, pre, header, footer);
            const f = Math.min(1, Math.max(0, scroll.scrollTop / Math.max(1, metrics.range)));
            setTxtPages({ current: Math.min(metrics.pages, Math.floor(f * (metrics.pages - 1)) + 1), total: metrics.pages });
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
          await el.open(fileSource instanceof Blob
            ? new File([fileSource], `${book.title}.${book.format}`, { type: fileSource.type })
            : fileSource);
          if (signal.aborted) { disposeView(el); return; }
          view.current = el;
          setToc(el.book.toc ?? []);
          await applyFoliateAppearance(el, appearance);
          const marginalRenderer = el.renderer as unknown as MarginalRenderer;
          marginalRenderer.setMarginalRenderer?.(() => paintMarginals(marginalRenderer, chromeRef.current));
          const syncHeadOverlay = (doc: Document | null | undefined) => {
            const target = el.renderer as unknown as HTMLElement;
            const overlay = !el.isFixedLayout
              && target.getAttribute('flow') === 'paginated'
              && !!doc?.documentElement.classList.contains('iread-bleed-header');
            target.toggleAttribute('head-overlay', overlay);
          };
          const applyHeaderCover = (covered: boolean) => {
            if (el.isFixedLayout) {
              setPageHeaderCovered(false);
              return;
            }
            const current = chromeRef.current;
            chromeRef.current = pageChromeSnapshot(current.header, current.footer,
              headerVisibleRef.current && !covered, footerVisibleRef.current);
            (el.renderer as unknown as MarginalRenderer).refreshMarginals?.();
            setPageHeaderCovered(covered);
          };
          el.renderer.addEventListener('beforepage', event => {
            const { page, pages } = (event as CustomEvent<{ page: number; pages: number }>).detail;
            if (el.isFixedLayout || el.renderer.getAttribute('flow') === 'scrolled') return;
            if (!Number.isFinite(page) || !Number.isFinite(pages) || page <= 0 || page >= pages - 1) return;
            const hasBleed = currentDoc.current?.documentElement.classList.contains('iread-bleed-header');
            applyHeaderCover(!!hasBleed && page <= 1);
          }, { signal });
          el.addEventListener('load', event => {
            const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail;
            currentDoc.current = doc;
            if (chapterTracker.current.mode === 'sections') {
              const text = doc.body?.textContent ?? '';
              if (text) chapterTracker.current.counts.set(`section:${index}`, countChineseChars(text));
            }
            if (window.matchMedia('(pointer: coarse)').matches) {
              const style = doc.createElement('style');
              style.dataset.ireadSelection = '1';
              style.textContent = 'html, body, * { -webkit-user-select: none !important; user-select: none !important; -webkit-touch-callout: none !important; } *::selection { background: transparent !important; }';
              doc.head?.append(style);
            }
            doc.addEventListener('contextmenu', contextEvent => contextEvent.preventDefault(), { signal });
            doc.documentElement.dataset.ireadPage = String(index);
            const updateHeaderCover = () => {
              const hasBleed = doc.documentElement.classList.contains('iread-bleed-header');
              syncHeadOverlay(doc);
              applyHeaderCover(hasBleed
                && !el.isFixedLayout
                && (el.renderer.page ?? 1) <= 1
                && el.renderer.getAttribute('flow') !== 'scrolled');
            };
            const remarkBleedHeader = () => {
              if (signal.aborted) return;
              markLargeImagePage(doc);
              updateHeaderCover();
            };
            markLargeImagePage(doc);
            updateHeaderCover();
            // Chapter head images are often decoded after the section load
            // event. Mark the page again once the image is actually available.
            requestAnimationFrame(remarkBleedHeader);
            window.setTimeout(remarkBleedHeader, 350);
            window.setTimeout(remarkBleedHeader, 1200);
            const pendingImages = Array.from(doc.querySelectorAll('img')).filter(image => !image.complete);
            if (pendingImages.length) {
              void Promise.all(pendingImages.map(image => new Promise<void>(resolve => {
                image.addEventListener('load', () => resolve(), { once: true });
                image.addEventListener('error', () => resolve(), { once: true });
              }))).then(() => { if (!signal.aborted) requestAnimationFrame(remarkBleedHeader); });
            }
            if (!edgeGuardedDocs.has(doc)) {
              edgeGuardedDocs.add(doc);
              installEdgeBackGesture(doc, () => true, () => {
                window.dispatchEvent(new Event('iread-edge-back'));
              }, signal);
            }
            if (el.isFixedLayout) {
              setFixedLayout(true);
              const current = appearanceRef.current;
              paintPdfMarks(doc, marks.current, current.theme === 'night' || current.theme === 'oled',
                current.eink || current.theme === 'eink', searchLocator.current);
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
            let docPress: { id: number; x: number; y: number; at: number } | null = null;
            let docSuppressClick = false;
            let docPopupDismissed = false;
            let docLongPress: number | undefined;
            const cancelDocLongPress = () => {
              if (docLongPress) window.clearTimeout(docLongPress);
              docLongPress = undefined;
            };
            doc.addEventListener('pointerdown', (event) => {
              currentDoc.current = doc;
              interact.current();
              const hadPopup = !!document.querySelector('.footnote-popover');
              setFootnotePopup(null);
              const hadSelection = !!selection.current;
              changeQuote(null);
              docSuppressClick = hadSelection;
              docPopupDismissed = hadPopup;
              cancelDocLongPress();
              if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) { docPress = null; return; }
              docPress = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
              if (customSelectionMode && !(event.target as Element)?.closest?.('a[href], button, input, textarea, select')) {
                const x = event.clientX, y = event.clientY;
                docLongPress = window.setTimeout(() => {
                  docLongPress = undefined;
                  const range = wordRangeAtPoint(doc, x, y, doc.body);
                  if (!range) return;
                  docSuppressClick = true;
                  applyCustomSelection(range, doc, index);
                }, 480);
              }
            }, { signal });
            doc.addEventListener('pointermove', (event) => {
              if (!docPress || docPress.id !== event.pointerId) return;
              if (Math.hypot(event.clientX - docPress.x, event.clientY - docPress.y) > 10) cancelDocLongPress();
            }, { signal, passive: true });
            doc.addEventListener('pointerup', (event) => {
              const press = docPress;
              docPress = null;
              cancelDocLongPress();
              if (!press || press.id !== event.pointerId) return;
              docSuppressClick = docSuppressClick || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12 || performance.now() - press.at > 650;
            }, { signal });
            doc.addEventListener('pointercancel', () => { cancelDocLongPress(); docPress = null; docSuppressClick = true; }, { signal });
            doc.addEventListener('click', (event) => {
              if (docSuppressClick) { docSuppressClick = false; return; }
              if (event.defaultPrevented
                || (event.target as Element)?.closest?.('a[href], button, input, textarea, select, [role="button"]')) return;
              if (performance.now() < backdropGuardRef.current) return;
              const docWidth = doc.documentElement.clientWidth || 1;
              const pageSize = view.current?.renderer.size;
              let ratio = pageSize && docWidth > pageSize * 1.5
                ? (event.clientX % pageSize) / pageSize
                : event.clientX / docWidth;
              // In a two-page spread the exact screen centre is the gutter;
              // treat it as the centre of the visible page for toolbar toggling.
              if (pageSize && docWidth > pageSize * 1.5 && Math.abs(event.clientX - docWidth / 2) < Math.max(6, pageSize * .04)) ratio = .5;
              if (docPopupDismissed) {
                docPopupDismissed = false;
                if (ratio >= 0.3 && ratio <= 0.7) toggleChromeRef.current();
                return;
              }
              if (ratio >= 0.3 && ratio <= 0.7) { toggleChromeRef.current(); return; }
              if (doc.getSelection()?.toString().trim() || !appearanceRef.current.tapToTurn) return;
              if (ratio < 0.3) void view.current?.prev().catch(() => setError('无法翻页'));
              else if (ratio > 0.7) void view.current?.next().catch(() => setError('无法翻页'));
            }, { signal });
            doc.addEventListener('wheel', () => interact.current(), { signal, passive: true });
            doc.addEventListener('touchmove', () => interact.current(), { signal, passive: true });
            doc.addEventListener('keydown', event => { interact.current(); shortcut.current(event); }, { signal });
          }, { signal });
          el.addEventListener('external-link', event => event.preventDefault(), { signal });
          el.addEventListener('link', event => {
            const { a, href } = (event as CustomEvent<{ a?: Element; href: string }>).detail;
            if (!a || !isFootnoteReference(a)) return;
            if (!href.includes('#')) return;
            if (a.closest('nav, [role="doc-toc"]')) return;
            if (appearanceRef.current.footnoteAction !== 'popup') return;
            event.preventDefault();
            const marker = a.textContent?.replace(/\s+/g, ' ').trim() || '';
            const frame = a.ownerDocument.defaultView?.frameElement as HTMLElement | null;
            const aRect = a.getBoundingClientRect();
            const frameRect = frame?.getBoundingClientRect();
            const frameScale = frameRect && a.ownerDocument.documentElement.clientWidth
              ? frameRect.width / a.ownerDocument.documentElement.clientWidth : 1;
            const position = {
              x: (frameRect?.left ?? 0) + aRect.left * frameScale + (aRect.width * frameScale) / 2,
              y: (frameRect?.top ?? 0) + aRect.top * frameScale,
            };
            void (async () => {
              const resolved = el.book.resolveHref?.(href);
              if (!resolved) { await el.goTo(href); return; }
              const contents = el.renderer.getContents?.() ?? [];
              const current = contents.find(content => content.doc === currentDoc.current);
              let doc = current && current.index === resolved.index ? current.doc : undefined;
              if (!doc) doc = await el.book.sections?.[resolved.index]?.createDocument?.();
              const target = doc ? resolved.anchor(doc) : null;
              let text = '';
              if (target) {
                const targetElement = (target as Element).nodeType === 1
                  ? target as Element
                  : (((target as Range).startContainer as Node | undefined)?.parentElement ?? null);
                const inline = new Set(['a', 'span', 'sup', 'sub', 'em', 'strong', 'i', 'b', 'small', 'big']);
                let block: Element | null = targetElement;
                while (block && inline.has(block.tagName.toLowerCase()) && block.parentElement) block = block.parentElement;
                if (block === doc?.body) {
                  const sibling = targetElement?.nextElementSibling;
                  block = sibling && !inline.has(sibling.tagName.toLowerCase()) ? sibling : targetElement;
                }
                text = block?.textContent?.replace(/\s+/g, ' ').trim() || '';
                const digits = marker.replace(/\D/g, '');
                if (marker && text.startsWith(marker)) text = text.slice(marker.length).trim();
                else if (digits) {
                  const escaped = digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  const lead = text.match(new RegExp(`^\\s*[\\[(（]?\\s*${escaped}\\s*[\\])）]?[.:：、]?\\s*`));
                  if (lead) text = text.slice(lead[0].length).trim();
                }
                if (!text || text === marker) {
                  const sibling = block?.nextElementSibling ?? targetElement?.nextElementSibling;
                  text = sibling?.textContent?.replace(/\s+/g, ' ').trim() || '';
                }
              }
              if (!text) { await el.goTo(href); return; }
              setFootnotePopup({ marker, text: text.slice(0, 4000), ...position });
            })().catch(() => { void el.goTo(href).catch(() => setError('无法打开注释')); });
          }, { signal });
          el.addEventListener('draw-annotation', event => {
            const { draw, annotation, doc, range } = (event as CustomEvent<{ draw: (fn: Draw, options: Parameters<Draw>[1]) => void; annotation: TextMark & { type?: Annotation['type'] }; doc?: Document; range?: Range }>).detail;
            const current = appearanceRef.current;
            const eink = current.eink || current.theme === 'eink';
            const dark = current.theme === 'night' || current.theme === 'oled';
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
            const { fraction, cfi, section, tocItem, location } = (event as CustomEvent<{ fraction?: number; cfi?: string; section?: { current: number; total: number }; tocItem?: TocItem; location?: { current?: number; total?: number } }>).detail;
            if (location?.total) setLocationPages(location.total);
            if (section) {
              const key = `section:${section.current}`;
              enterChapter(key);
              if (chapterTracker.current.tracking && (fraction ?? 0) >= 0.995) finishChapter(key);
            }
            chapter.current = tocItem?.label ?? '';
            setChapterLabel(tocItem?.label ?? '');
            setSectionInfo(section ? { current: section.current, total: section.total } : null);
            setCurrentHref(tocItem?.href ?? '');
            const bleedHeader = currentDoc.current?.documentElement.classList.contains('iread-bleed-header');
            syncHeadOverlay(currentDoc.current);
            applyHeaderCover(!!bleedHeader
              && !el.isFixedLayout
              && (el.renderer.page ?? 1) <= 1
              && el.renderer.getAttribute('flow') !== 'scrolled');
            persist(fraction ?? (section ? section.current / Math.max(section.total, 1) : 0), cfi, section?.current);
          }, { signal });
          await el.init({ lastLocation: saved?.cfi, showTextStart: true });
          const jumpTo = initialAnchor.current;
          if (jumpTo?.locator) await el.goTo(jumpTo.locator.page).catch(() => setError('无法跳转到标注位置'));
          else if (jumpTo?.cfi) await el.goTo(jumpTo.cfi).catch(() => setError('无法跳转到标注位置'));
          else if (jumpTo?.fraction != null) await el.goToFraction(jumpTo.fraction).catch(() => setError('无法跳转到标注位置'));
          chapterTracker.current.tracking = true;
          setLocationPages(el.lastLocation?.location?.total ?? null);
          const nextPage = el.next.bind(el);
          const prevPage = el.prev.bind(el);
          el.next = () => turnPage('next', nextPage);
          el.prev = () => turnPage('prev', prevPage);
          // A paginator render writes inline sizes on images. Clear the
          // max-width of the chapter head image after every render.
          const clearBleedImageWidths = () => {
            for (const content of el.renderer.getContents?.() ?? []) {
              for (const image of content.doc?.querySelectorAll<HTMLElement>('.iread-bleed-image') ?? []) {
                image.style.setProperty('max-width', 'none', 'important');
              }
            }
          };
          const layoutRenderer = el.renderer as unknown as { render?: () => void };
          const rawRender = layoutRenderer.render?.bind(layoutRenderer);
          if (rawRender) layoutRenderer.render = () => {
            rawRender();
            clearBleedImageWidths();
          };
          // init may have written image sizes after the initial load event.
          clearBleedImageWidths();
          if (!cachedIndex && !el.isFixedLayout && book.format !== 'pdf' && book.format !== 'cbz') {
            void (async () => {
              try {
                const sections = el.book.sections ?? [];
                const labels = new Map<number, string>();
                for (const item of flattenToc(el.book.toc ?? [])) {
                  if (!item.href) continue;
                  const resolved = el.resolveNavigation(item.href);
                  if (resolved && !labels.has(resolved.index)) labels.set(resolved.index, item.label);
                }
                const built: BookChapterIndex['chapters'] = [];
                for (let index = 0; index < sections.length; index++) {
                  if (signal.aborted) return;
                  let chars = 0;
                  try {
                    const doc = await sections[index].createDocument?.();
                    if (signal.aborted) return;
                    chars = countDocumentChars(doc);
                  } catch { /* one broken content file must not block the other chapters */ }
                  built.push({
                    index, label: labels.get(index), chars,
                    locator: { section: index }, startFraction: 0,
                  });
                }
                if (signal.aborted) return;
                const builtIndex = makeSectionChapterIndex(book.id, book.sha256, built);
                setChapterIndex(builtIndex);
                chapterTracker.current.counts = new Map(builtIndex.chapters.map(entry => [
                  `section:${entry.locator.section ?? entry.index}`, entry.chars,
                ]));
                await saveChapterIndex(builtIndex);
                if (book.totalChars !== builtIndex.totalChars) await updateBookMeta(book.id, { totalChars: builtIndex.totalChars });
              } catch { /* index building is best effort; reading still works */ }
            })();
          }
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
      txtScrollRef.current = null;
      txtHeaderRef.current = null;
      txtFooterRef.current = null;
      container.replaceChildren();
    };
  }, [book, interact, resetChapterTracker]);
  useEffect(() => {
    if (!ready) return;
    const current = appearanceRef.current;
    const pre = textView.current;
    const scroller = txtScrollRef.current;
    if (pre && scroller) {
      const metrics = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
      const fraction = Math.min(1, Math.max(0, scroller.scrollTop / Math.max(1, metrics.range)));
      applyTxtAppearance(pre, current);
      const hostElement = host.current;
      if (hostElement) {
        void (async () => {
          const existing = hostElement.querySelector<HTMLStyleElement>('style[data-iread-font]');
          if (isCustomFontFamily(current.fontFamily)) {
            const css = await fontFaceCss(current.fontFamily);
            const face = existing ?? document.createElement('style');
            face.dataset.ireadFont = '1';
            face.textContent = css;
            if (!face.parentElement) hostElement.prepend(face);
          } else existing?.remove();
        })().catch(() => undefined);
      }
      requestAnimationFrame(() => {
        const next = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
        scroller.scrollTop = fraction * next.range;
      });
    } else if (view.current) {
      if (current.flow === 'scrolled') setPageHeaderCovered(false);
      void applyFoliateAppearance(view.current, current).catch(() => undefined);
    }
  }, [ready, settings, bookTheme]);
  useEffect(() => {
    if (!ready) return;
    let timer: number | undefined;
    const reflow = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (view.current) void applyFoliateAppearance(view.current, appearanceRef.current).catch(() => undefined);
      }, 120);
    };
    window.addEventListener('resize', reflow);
    window.addEventListener('orientationchange', reflow);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('resize', reflow);
      window.removeEventListener('orientationchange', reflow);
    };
  }, [ready]);
  const close = async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const pre = textView.current;
    const scroller = txtScrollRef.current;
    if (pre && scroller) {
      const metrics = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
      const fraction = Math.max(0, Math.min(1, scroller.scrollTop / Math.max(1, metrics.range)));
      // The last scroll event can still be queued when the user taps Back.
      if (Math.abs(fraction - progress) > 0.00001) {
        pending.current = pending.current.then(() => saveProgress(book.id, { fraction, percent: fraction }));
      }
    }
    try { await pending.current; }
    catch { pending.current = Promise.resolve(); closingRef.current = false; setError('无法完整保存进度，请再次返回书架'); return; }
    try { await clock.finish(); } catch { closingRef.current = false; setError('无法完整保存阅读记录，请再次返回书架'); return; }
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
      utterance.rate = appearanceRef.current.ttsRate || 1;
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
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const updateWidth = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', updateWidth);
    window.addEventListener('orientationchange', updateWidth);
    return () => {
      window.removeEventListener('resize', updateWidth);
      window.removeEventListener('orientationchange', updateWidth);
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      const nav = navigator as Navigator & { getBattery?: () => Promise<{ level: number; charging: boolean }> };
      if (!nav.getBattery) { if (!cancelled) setBattery(null); return; }
      try {
        const value = await nav.getBattery();
        if (!cancelled) setBattery({ level: value.level, charging: value.charging });
      } catch { if (!cancelled) setBattery(null); }
    };
    void read();
    const timer = window.setInterval(() => { void read(); }, 60000);
    return () => { cancelled = true; window.clearInterval(timer); };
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
    jumpGuardRef.current = performance.now() + 1200;
    changeQuote(null);
    if (target.startsWith('txt:')) {
      const pre = textView.current;
      if (!pre) return;
      const offset = Number(target.slice(4));
      const total = Math.max(1, pre.textContent?.length ?? 1);
      const scroller = txtScrollRef.current;
      if (!scroller) return;
      const metrics = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
      scroller.scrollTop = (offset / total) * metrics.range;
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
  const openTab = (tab: ReaderTab) => {
    setLastPanel(tab);
    setPanel(tab);
    setMenuNotice('');
  };
  const toggleChrome = () => {
    setMoreOpen(false);
    if (panel === null) openTab(lastPanel);
    else setPanel(null);
  };
  toggleChromeRef.current = toggleChrome;
  const currentBookmark = bookmarks.find(item => fixedLayout
    ? (item.locator ? item.locator.page === (sectionInfo?.current ?? -1) : false)
    : (item.cfi && location.current ? item.cfi === location.current : Math.abs(item.fraction - progress) < 0.005));
  const toggleBookmark = async () => {
    if (!currentBookmark) { await bookmark(); return; }
    try {
      await deleteBookmark(currentBookmark.id);
      setBookmarks(items => items.filter(item => item.id !== currentBookmark.id));
    } catch { setMenuNotice('无法删除书签'); }
  };
  const seekTo = async (percent: number) => {
    jumpGuardRef.current = performance.now() + 1200;
    const fraction = Math.max(0, Math.min(1, percent / 100));
    const pre = textView.current;
    const scroller = txtScrollRef.current;
    if (pre && scroller) {
      const metrics = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
      scroller.scrollTop = fraction * metrics.range;
      return;
    }
    try { await view.current?.goToFraction(fraction); } catch { setMenuNotice('无法跳转到该进度'); }
  };
  const changeBookTheme = async (value: ReaderSettings['theme'] | 'inherit') => {
    setBookTheme(value);
    try { await updateBookMeta(book.id, { readerTheme: value }); }
    catch { setMenuNotice('无法保存本书主题'); }
  };
  const pageToken = (token: PageChromeToken): string => {
    switch (token) {
      case 'title': return book.title;
      case 'chapter': return chapterLabel || (sectionInfo ? `第 ${sectionInfo.current + 1} 页` : '');
      case 'page':
        if (fixedLayout && sectionInfo) return `${sectionInfo.current + 1} / ${sectionInfo.total}`;
        if (txtPages) return `${txtPages.current} / ${txtPages.total}`;
        return sectionInfo ? `${sectionInfo.current + 1} / ${sectionInfo.total}` : '';
      case 'progress': return `${Math.round(progress * 100)}%`;
      case 'time': return now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      case 'battery': return battery ? `${Math.round(battery.level * 100)}%` : '';
      default: return '';
    }
  };
  const headerParts = [settings.pageHeader.left, settings.pageHeader.center, settings.pageHeader.right].map(pageToken);
  const footerParts = [settings.pageFooter.left, settings.pageFooter.center, settings.pageFooter.right].map(pageToken);
  const headerVisible = settings.pageHeader.show && headerParts.some(Boolean);
  const footerVisible = settings.pageFooter.show && footerParts.some(Boolean);
  headerVisibleRef.current = headerVisible;
  footerVisibleRef.current = footerVisible;
  const pageHeaderVisible = headerVisible && !pageHeaderCovered;
  chromeRef.current = pageChromeSnapshot(headerParts as [string, string, string], footerParts as [string, string, string], pageHeaderVisible, footerVisible);
  useLayoutEffect(() => {
    const renderer = view.current?.renderer as unknown as MarginalRenderer | undefined;
    renderer?.refreshMarginals?.();
    if (txtHeaderRef.current) paintPageChromeSlot(txtHeaderRef.current, headerParts as [string, string, string], headerVisible);
    if (txtFooterRef.current) paintPageChromeSlot(txtFooterRef.current, footerParts as [string, string, string], footerVisible);
  }, [headerVisible, footerVisible, pageHeaderCovered, headerParts.join('\u001f'), footerParts.join('\u001f'), ready]);
  useLayoutEffect(() => {
    const renderer = view.current?.renderer as unknown as HTMLElement | undefined;
    if (!renderer) return;
    const height = pageChromeMargin(viewportWidth);
    const headerHeight = headerVisible ? height : 0;
    const footerHeight = footerVisible ? height : 0;
    const baseMargin = Math.max(headerHeight, footerHeight);
    const value = `${baseMargin}px`;
    if (!view.current?.isFixedLayout) {
      // Collapse only the header row on chapter head-image pages, so the image
      // reaches the top while the footer remains in place.
      const head = `${headerHeight}px`;
      const foot = `${footerHeight}px`;
      if (renderer.getAttribute('head-margin') !== head) renderer.setAttribute('head-margin', head);
      if (renderer.getAttribute('foot-margin') !== foot) renderer.setAttribute('foot-margin', foot);
    }
    if (renderer.getAttribute('margin') !== value) renderer.setAttribute('margin', value);
  }, [headerVisible, footerVisible, ready, fixedLayout, viewportWidth]);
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
    const scroller = txtScrollRef.current;
    if (pre && scroller) {
      const metrics = txtScrollMetrics(scroller, pre, txtHeaderRef.current, txtFooterRef.current);
      scroller.scrollTop += (dir === 'prev' ? -1 : 1) * metrics.viewportHeight * 0.9;
    } else void view.current?.[dir]().catch(() => setError('无法翻页'));
    if (settings.eink || settings.theme === 'eink') {
      einkTurns.current += 1;
      if (settings.einkRefreshEvery > 0 && einkTurns.current % settings.einkRefreshEvery === 0) flash();
    }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!ready || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'Escape') {
        if (moreOpen) { setMoreOpen(false); return; }
        if (panel) { setPanel(null); return; }
        if (quote) { changeQuote(null); return; }
        return;
      }
      const target = event.target as HTMLElement | null;
      if (panel || target?.isContentEditable || target?.closest?.('textarea,input,select')) return;
      const previous = ['ArrowLeft', 'PageUp'].includes(event.key);
      if (!previous && !['ArrowRight', 'PageDown'].includes(event.key)) return;
      event.preventDefault();
      nav(previous ? 'prev' : 'next');
    };
    shortcut.current = key;
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [ready, panel, quote, moreOpen]);
  const chosenFont = ['serif', 'sans-serif', 'system-ui'].includes(settings.fontFamily) ? settings.fontFamily
    : (fonts.some(font => font.family === settings.fontFamily) ? settings.fontFamily : 'serif');
  const panelTitle = panel === 'search' ? '书内搜索' : panel === 'compose' ? '写笔记'
    : (READER_TABS.find(([key]) => key === panel)?.[1] ?? '显示');
  const tocMeta = useMemo<TocMetaMap>(() => {
    const out: TocMetaMap = {};
    const totalPages = book.format === 'txt' ? txtPages?.total ?? null : locationPages;
    const pageAt = (fraction: number): number | null => totalPages
      ? Math.max(1, Math.min(totalPages, Math.ceil(fraction * totalPages)))
      : null;
    if (chapterIndex) {
      if (book.format === 'txt') {
        for (const entry of chapterIndex.chapters) {
          out[`txt:${entry.locator.offset ?? 0}`] = {
            chars: entry.chars, page: pageAt(entry.startFraction),
          };
        }
      } else {
        for (const item of flattenToc(toc)) {
          if (!item.href) continue;
          const resolved = view.current?.resolveNavigation(item.href);
          if (!resolved) continue;
          const entry = chapterIndex.chapters[resolved.index];
          if (!entry) continue;
          out[item.href] = { chars: entry.chars, page: pageAt(entry.startFraction) };
        }
      }
    } else if (book.format === 'pdf' || book.format === 'cbz') {
      for (const item of flattenToc(toc)) {
        if (!item.href) continue;
        const resolved = view.current?.resolveNavigation(item.href);
        if (resolved) out[item.href] = { chars: null, page: resolved.index + 1 };
      }
    }
    return out;
  }, [book.format, chapterIndex, locationPages, toc, txtPages?.total]);
  return <div className={`reader-shell theme-${effectiveTheme}${settings.eink || effectiveTheme === 'eink' ? ' eink' : ''}${chromeHidden ? ' immersive' : ''}${fixedLayout ? ' fixed-layout' : ''}`}
    style={{ '--iread-page-chrome-padding': `${settings.margin}px` } as React.CSSProperties}>
    <header className="reader-bar" hidden={chromeHidden}>
      <button className="icon-button" onClick={() => void close()} aria-label="返回书架"><Icon name="back" size={22} /></button>
      <div className="reader-bar-spacer" />
      <div className="reader-bar-actions">
        {speaking && <button type="button" className="tts-stop" onClick={stopTTS}>停止朗读</button>}
        <button type="button" className="icon-button" disabled={!ready} aria-label="书内搜索" onClick={() => { setMoreOpen(false); panel === 'search' ? setPanel(null) : setPanel('search'); }}><Icon name="search" size={21} /></button>
        <button type="button" className={`icon-button${currentBookmark ? ' is-active' : ''}`} disabled={!ready} aria-label={currentBookmark ? '移除当前书签' : '添加当前书签'} aria-pressed={!!currentBookmark} onClick={() => void toggleBookmark()}><Icon name="bookmark" size={21} /></button>
        <button type="button" className="icon-button" disabled={!ready} aria-label="更多" aria-expanded={moreOpen} onClick={() => setMoreOpen(value => !value)}><Icon name="more" size={22} /></button>
      </div>
    </header>
    {moreOpen && panel && <>
      <div className="reader-more-layer" onMouseDown={() => setMoreOpen(false)}>
        <div className="reader-more-menu" role="menu" aria-label="更多操作" onMouseDown={event => event.stopPropagation()}>
          <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setPanel(null); void toggleFullscreen(); }}>{fullscreenActive ? '退出全屏' : immersiveFullscreen ? '沉浸阅读' : '全屏阅读'}</button>
          <button type="button" role="menuitem" onClick={() => {
            setMoreOpen(false);
            onSettings({
              pageHeader: { ...settings.pageHeader, show: !settings.pageHeader.show },
              pageFooter: { ...settings.pageFooter, show: !settings.pageFooter.show },
            });
          }}>{headerVisible || footerVisible ? '隐藏页头页脚' : '显示页头页脚'}</button>
        </div>
      </div>
    </>}
    <div className="reader-page" ref={pageRef}>
    <div className="reader-body">
      <div ref={host} className="reader-canvas" style={settings.brightness < 100 ? { filter: `brightness(${settings.brightness}%)` } : undefined} />
      {(!ready || error) && <div className="reader-loading" role={error ? 'alert' : 'status'}>{error || '正在加载书籍…'}</div>}
      {ready && quote && !panel && <div className="reader-selection" role="group" aria-label="选中文本操作"><InkPicker value={inkColor} onChange={setInkColor} /><button onClick={() => void copySelection()}>{selectionCopied ? '已复制' : '复制'}</button><button disabled={saving} onClick={() => void saveMark('underline')}>划线</button><button onClick={() => setPanel('compose')}>写笔记</button>{ttsSupported && <button onClick={() => speaking ? stopTTS() : speakTTS()}>{speaking ? '停止朗读' : '朗读'}</button>}<button onClick={() => changeQuote(null)}>取消</button></div>}
      {panel && <>
        <div className="reader-menu-backdrop" onMouseDown={() => {
          if (performance.now() < backdropGuardRef.current) return;
          backdropGuardRef.current = performance.now() + 180;
          setPanel(null);
        }} />
        <div className="reader-menu-wrap">
        <aside className="reader-tools reader-menu" role="dialog" aria-label={panelTitle}>
          <span className="sheet-handle" aria-hidden="true" />
          <div className="reader-menu-head">
            <strong>{panelTitle}</strong>
            <button type="button" className="reader-menu-close" onClick={() => setPanel(null)}>完成</button>
          </div>
          {menuNotice && <p className="reader-menu-notice" role="alert">{menuNotice}</p>}
          <div className={`reader-menu-scroll${panel === 'toc' ? ' is-toc' : ''}`}>
            {panel === 'search' && <BookSearch pre={textView.current} view={view.current?.isFixedLayout ? null : view.current}
              search={view.current?.isFixedLayout ? searchFixed : undefined}
              jump={anchor => {
                jumpGuardRef.current = performance.now() + 1200;
                setPanel(null);
                changeQuote(null);
                if (textView.current) {
                  const scroller = txtScrollRef.current;
                  if (scroller) revealText(textView.current, anchor, 0, scroller, txtHeaderRef.current?.offsetHeight ?? 0);
                }
                else void jump(anchor);
              }} />}
            {panel === 'compose' && <div className="reader-compose">
              {quote && <blockquote className="reader-quote">{quote.text}</blockquote>}
              {quote && <InkPicker value={inkColor} onChange={setInkColor} />}
              <label>写下此刻的想法<textarea autoFocus value={noteText} onChange={event => setNoteText(event.target.value)} placeholder="这段内容让我想到…" /></label>
              <div className="reader-compose-actions">
                <button type="button" className="secondary" onClick={() => setPanel(null)}>取消</button>
                <button type="button" className="secondary" disabled={!noteText.trim() || saving} onClick={async () => { await saveMark('note'); setPanel(null); }}>保存笔记</button>
              </div>
            </div>}
            {panel === 'toc' && <div className="reader-tab-content">{toc.length ? <Contents items={toc} current={currentHref} jump={href => { setFootnotePopup(null); void jump(href); setPanel(null); }} meta={tocMeta} /> : <p className="reader-hint">这本书没有目录。</p>}</div>}
            {panel === 'notes' && <div className="reader-tab-content">
              <div className="reader-tab-actions"><button type="button" className="secondary" onClick={() => setPanel('compose')}>写笔记</button><button type="button" className="secondary" onClick={() => void toggleBookmark()}>{currentBookmark ? '移除当前书签' : '添加当前书签'}</button></div>
              <h4>书签 · {bookmarks.length}</h4>
              {!bookmarks.length ? <p className="reader-hint">还没有书签。</p> : [...bookmarks].reverse().map(b => <article key={b.id} className="tool-item reader-mark">
                <button type="button" disabled={!b.cfi && !b.locator && book.format !== 'txt'} onClick={() => {
                  setPanel(null);
                  jumpGuardRef.current = performance.now() + 1200;
                  const pre = textView.current;
                  if (pre && txtScrollRef.current) {
                    changeQuote(null);
                    const metrics = txtScrollMetrics(txtScrollRef.current, pre, txtHeaderRef.current, txtFooterRef.current);
                    txtScrollRef.current.scrollTop = b.fraction * metrics.range;
                  }
                  else if (b.locator) { changeQuote(null); void view.current?.goTo(b.locator.page).catch(() => setError('无法跳转到书签')); }
                  else if (b.cfi) void jump(b.cfi);
                }}>{b.text || `${Math.round(b.fraction * 100)}%`}</button>
                <button type="button" aria-label={`删除书签：${b.text}`} onClick={async () => {
                  try { await deleteBookmark(b.id); setBookmarks(items => items.filter(x => x.id !== b.id)); }
                  catch { setMenuNotice('无法删除书签'); }
                }}>删除</button>
              </article>)}
              <h4>标注 · {annotations.length}</h4>
              {!annotations.length ? <p className="reader-hint">还没有划线或想法。</p> : [...annotations].reverse().map(a => <article className="tool-item reader-mark" key={a.id}>
                <button type="button" disabled={!a.cfi && !a.locator && book.format !== 'txt'} onClick={() => {
                  setPanel(null);
                  jumpGuardRef.current = performance.now() + 1200;
                  const pre = textView.current;
                  if (pre) {
                    changeQuote(null);
                    const scroller = txtScrollRef.current;
                    if (scroller) revealText(pre, a.cfi, a.percent ?? 0, scroller, txtHeaderRef.current?.offsetHeight ?? 0);
                  }
                  else if (a.locator) { changeQuote(null); void view.current?.goTo(a.locator.page).catch(() => setError('无法跳转到标注位置')); }
                  else if (a.cfi) { changeQuote(null); void jump(a.cfi); }
                }}>{a.text}</button>
                {a.note && a.note !== a.text && <p>{a.note}</p>}
                <button type="button" onClick={() => void shareAnnotation(a)} aria-label={`生成分享卡片：${a.text}`}>分享</button>
                <button type="button" onClick={() => void removeMark(a)} aria-label={`删除标注：${a.text}`}>删除</button>
              </article>)}
            </div>}
            {panel === 'progress' && <div className="reader-tab-content reader-progress-panel">
              <div className="reader-progress-summary"><strong>{Math.round(progress * 100)}%</strong><small>{fixedLayout && sectionInfo ? `第 ${sectionInfo.current + 1} / ${sectionInfo.total} 页` : (chapterLabel || book.title)}</small></div>
              <BigRange label="阅读进度" value={Math.round(progress * 100)} min={0} max={100} step={1} valueText={`${Math.round(progress * 100)}%`} onChange={value => void seekTo(value)} />
              <div className="reader-progress-labels"><span>开头</span><span>结尾</span></div>
              <p className="reader-hint">拖动后可跳转到全书相应位置。</p>
              <div className="reader-time-estimate" role="group" aria-label="阅读时间估计">
                <div><span>已读</span><strong>{timeEstimate ? formatDuration(timeEstimate.read) : '计算中…'}</strong></div>
                <div><span>预计还需</span><strong>{!timeEstimate ? '计算中…' : timeEstimate.remaining == null ? '继续阅读后估算' : timeEstimate.remaining <= 0 ? '即将读完' : formatDuration(timeEstimate.remaining)}</strong></div>
                <small>{fixedLayout ? '固定版式按进度估算' : '按当前进度和阅读速度估算'}</small>
              </div>
            </div>}
            {panel === 'display' && <div className="reader-tab-content">
              <label className="reader-control"><span>亮度</span><BigRange label="阅读亮度" value={settings.brightness} min={40} max={100} valueText={`${settings.brightness}%`} onChange={value => onSettings({ brightness: value })} /></label>
              {fixedLayout && <p className="reader-hint">固定版式 PDF 不支持字号、行距、段间距和字体调整。</p>}
              <label className="reader-control"><span>字号</span><BigRange label="字号" value={settings.fontSize} min={14} max={30} disabled={fixedLayout} valueText={`${settings.fontSize}px`} onChange={value => onSettings({ fontSize: value })} /></label>
              <label className="reader-control"><span>行距</span><BigRange label="行距" value={settings.lineHeight} min={1.2} max={2.2} step={0.1} disabled={fixedLayout} valueText={String(settings.lineHeight)} onChange={value => onSettings({ lineHeight: value })} /></label>
              <label className="reader-control"><span>段间距</span><BigRange label="段间距" value={settings.paragraphSpacing} min={0} max={2} step={0.1} disabled={fixedLayout} valueText={String(settings.paragraphSpacing)} onChange={value => onSettings({ paragraphSpacing: value })} /></label>
              {book.format === 'txt' && <p className="reader-hint">TXT 的段间距由原文空行决定；此滑轨用于 EPUB 等流式书籍。</p>}
              <label className="reader-control"><span>字重</span><BigRange label="字重" value={settings.fontWeight} min={300} max={700} step={100} disabled={fixedLayout} valueText={String(settings.fontWeight)} onChange={value => onSettings({ fontWeight: value })} /></label>
              <div className="reader-theme-section"><span className="reader-section-label">主题</span>
                <div className="reader-theme-swatches">{READER_THEMES.map(([value, label]) => <button key={value} type="button" className={`reader-theme-swatch swatch-${value}${settings.theme === value ? ' active' : ''}`} aria-label={`主题：${label}`} aria-pressed={settings.theme === value} onClick={() => onSettings({ theme: value })}><span>{label}</span></button>)}</div>
              </div>
              <div className="reader-select-row"><span>本书主题</span><CustomSelect label="本书主题" value={bookTheme} options={[
                { value: 'inherit', label: '跟随全局' }, ...READER_THEMES.map(([value, label]) => ({ value, label })),
              ]} onChange={value => void changeBookTheme(value as ReaderSettings['theme'] | 'inherit')} /></div>
              <div className="reader-select-row"><span>字体</span><CustomSelect label="字体" value={chosenFont} disabled={fixedLayout}
                options={[{ value: 'serif', label: '衬线体' }, { value: 'sans-serif', label: '无衬线体' }, { value: 'system-ui', label: '系统字体' },
                  ...fonts.map(font => ({ value: font.family, label: font.name }))]}
                onChange={value => onSettings({ fontFamily: value })} /></div>
              <div className="reader-select-row"><span>阅读模式</span><CustomSelect label="阅读模式" value={settings.flow} disabled={fixedLayout}
                options={[{ value: 'paginated', label: '分页' }, { value: 'scrolled', label: '滚动' }]}
                onChange={value => onSettings({ flow: value as ReaderSettings['flow'] })} /></div>
              <button type="button" className="reader-link-button" onClick={() => openTab('more')}>页头页脚与更多设置</button>
            </div>}
            {panel === 'more' && <div className="reader-tab-content reader-more-settings">
              <h4>页头页脚</h4>
              <PageChromeSettings settings={settings} onSave={onSettings} />
              <h4>排版</h4>
              <label className="reader-control"><span>左右边距</span><BigRange label="左右边距" value={settings.margin} min={0} max={64} step={2} disabled={fixedLayout} valueText={`${settings.margin}px`} onChange={value => onSettings({ margin: value })} /></label>
              <label className="reader-control"><span>上边距</span><BigRange label="上边距" value={settings.marginTop} min={0} max={80} step={2} disabled={fixedLayout} valueText={`${settings.marginTop}px`} onChange={value => onSettings({ marginTop: value })} /></label>
              <label className="reader-control"><span>下边距</span><BigRange label="下边距" value={settings.marginBottom} min={0} max={80} step={2} disabled={fixedLayout} valueText={`${settings.marginBottom}px`} onChange={value => onSettings({ marginBottom: value })} /></label>
              <div className="reader-check-grid">
                <label><input type="checkbox" checked={settings.indent} disabled={fixedLayout} onChange={event => onSettings({ indent: event.target.checked })} />首行缩进</label>
                <label><input type="checkbox" checked={settings.justify} disabled={fixedLayout} onChange={event => onSettings({ justify: event.target.checked })} />两端对齐</label>
                <label><input type="checkbox" checked={settings.hyphenate} disabled={fixedLayout} onChange={event => onSettings({ hyphenate: event.target.checked })} />连字符</label>
                <label><input type="checkbox" checked={settings.pageTurnAnimation} disabled={fixedLayout} onChange={event => onSettings({ pageTurnAnimation: event.target.checked })} />翻页动画</label>
                <label><input type="checkbox" checked={settings.tapToTurn} onChange={event => onSettings({ tapToTurn: event.target.checked })} />点击翻页</label>
              </div>
              <h4>操控与墨水屏</h4>
              <label className="reader-check-row"><input type="checkbox" checked={settings.eink} onChange={event => onSettings({ eink: event.target.checked })} />墨水屏适配</label>
              <div className="reader-select-row"><span>墨水屏刷新</span><CustomSelect label="墨水屏刷新间隔" value={String(settings.einkRefreshEvery)} disabled={!settings.eink}
                options={[[0, '关闭'], [4, '每 4 页'], [6, '每 6 页'], [10, '每 10 页'], [20, '每 20 页']].map(([value, label]) => ({ value: String(value), label: String(label) }))}
                onChange={value => onSettings({ einkRefreshEvery: Number(value) })} /></div>
              <div className="reader-select-row"><span>全屏方式</span><CustomSelect label="全屏方式" value={settings.fullscreenMode}
                options={[{ value: 'auto', label: '自动' }, { value: 'native', label: '浏览器全屏' }, { value: 'immersive', label: '应用内沉浸' }]}
                onChange={value => onSettings({ fullscreenMode: value as ReaderSettings['fullscreenMode'] })} /></div>
              <p className="reader-hint">自动：手机使用应用内沉浸（不触发浏览器全屏提示），桌面使用浏览器全屏。</p>
              <div className="reader-select-row"><span>角标点击</span><CustomSelect label="角标点击" value={settings.footnoteAction}
                options={[{ value: 'jump', label: '跳转到注释' }, { value: 'popup', label: '原地弹出信息' }]}
                onChange={value => onSettings({ footnoteAction: value as ReaderSettings['footnoteAction'] })} /></div>
              <div className="reader-select-row"><span>听书语速</span><CustomSelect label="听书语速" value={String(settings.ttsRate)}
                options={[[0.8, '0.8x'], [1, '1.0x'], [1.25, '1.25x'], [1.5, '1.5x']].map(([value, label]) => ({ value: String(value), label: String(label) }))}
                onChange={value => onSettings({ ttsRate: Number(value) })} /></div>
              <button type="button" className="secondary" onClick={() => { setPanel(null); void toggleFullscreen(); }}>{fullscreenActive ? '退出全屏' : immersiveFullscreen ? '进入沉浸' : '进入全屏'}</button>
              <p className="reader-hint">自定义字体请在「我的 → 阅读设置」中导入。</p>
            </div>}
          </div>
          {(['toc', 'notes', 'progress', 'display', 'more'] as ReaderTab[]).includes(panel as ReaderTab) && <nav className="reader-menu-tabs" role="tablist" aria-label="阅读菜单">
            {READER_TABS.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={panel === key} className={panel === key ? 'active' : ''} onClick={() => openTab(key)}>{label}</button>)}
          </nav>}
        </aside>
        <button type="button" className={`reader-tts-fab${speaking ? ' is-speaking' : ''}`} aria-label={speaking ? '停止听书' : '听书'} aria-pressed={speaking} disabled={!ttsSupported} onClick={() => speaking ? stopTTS() : speakTTS()}><Icon name="headphones" size={22} /></button>
        </div>
      </>}
    </div>
    </div>
    <span className="reader-progress reader-progress-sr" role="status" aria-label="阅读进度">{Math.round(progress * 100)}%</span>
    {selectionView && <div className="custom-selection-layer">
      {selectionView.rects.map((rect, index) => <span key={index} className="custom-selection-rect"
        style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }} />)}
      <button type="button" className="custom-selection-handle is-start" style={{ left: selectionView.start.x, top: selectionView.start.y }}
        aria-label="调整选区起点" onPointerDown={event => startCustomHandleDrag('start', event)} />
      <button type="button" className="custom-selection-handle is-end" style={{ left: selectionView.end.x, top: selectionView.end.y }}
        aria-label="调整选区终点" onPointerDown={event => startCustomHandleDrag('end', event)} />
    </div>}
    {footnotePopup && (() => {
      const width = Math.min(340, window.innerWidth - 24);
      const left = Math.max(width / 2 + 12, Math.min(window.innerWidth - width / 2 - 12, footnotePopup.x));
      const below = footnotePopup.y < 180;
      const maxHeight = below
        ? Math.max(80, Math.min(window.innerHeight * 0.45, window.innerHeight - footnotePopup.y - 28))
        : Math.max(80, Math.min(window.innerHeight * 0.45, footnotePopup.y - 24));
      const style: CSSProperties = below
        ? { left, top: footnotePopup.y + 14, maxHeight }
        : { left, bottom: window.innerHeight - footnotePopup.y + 12, maxHeight };
      return <div className="footnote-popover-layer">
        <div className={`footnote-popover${below ? ' is-below' : ''}`} role="dialog" aria-label="角标注释" style={style}>
          <div className="footnote-popover-head"><strong>角标注释</strong><button type="button" aria-label="关闭角标注释" onClick={() => setFootnotePopup(null)}>×</button></div>
          <div className="footnote-popover-text">{footnotePopup.text}</div>
        </div>
      </div>;
    })()}
  </div>;
}

/** Color swatches for the next highlight / note; e-ink hides them because marks are forced to black. */
function InkPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  return <div className="ink-picker" role="group" aria-label="标注颜色">{MARK_COLORS.map(color =>
    <button key={color.id} type="button" className={markColor(value) === color.id ? 'ink-swatch active' : 'ink-swatch'}
      style={{ '--swatch': color.swatch } as CSSProperties} aria-label={color.label} title={color.label}
      aria-pressed={markColor(value) === color.id} onClick={() => onChange(color.id)} />)}</div>;
}
