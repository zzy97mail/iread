import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { db, deleteBookRecords, mergeBookRecords } from './lib/db';
import { dayKey, formatDuration } from './lib/util';
import type { Annotation, Book, ReadingGoalSettings, ReadingSession } from './types';
import { ActionsMenu, useIsMobile } from './ActionsMenu';
import { Icon } from './Icon';
import { CustomSelect } from './CustomSelect';
import { Sheet } from './Sheet';
import { confirmDialog } from './Dialog';
import { ReadingGoals } from './ReadingGoals';
import { downloadBlob } from './lib/shareCard';
import { isPlausibleReadingSpeed } from './lib/readingSpeed';
import './stats.css';

const minute = 60;
const compactDuration = (seconds: number) => formatDuration(seconds).replace(/\s+/g, '');
const compactCount = (chars: number) => `${formatCount(chars)}字`.replace(/\s+/g, '');
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
type SummaryScope = 'day' | 'month' | 'year' | 'all';
const STATS_MODULES = [
  { key: 'summary', label: '阅读总览', hint: '12 项核心阅读指标' },
  { key: 'goals', label: '阅读目标', hint: '每日、每周和年度目标' },
  { key: 'trend', label: '阅读时间趋势', hint: '按月份展示阅读时长' },
  { key: 'preferences', label: '阅读偏好', hint: '分类与标签阅读占比' },
  { key: 'authors', label: '作者云', hint: '按阅读时长加权的作者' },
  { key: 'ranking', label: '阅读时长排行榜', hint: '按书籍排行与封面' },
  { key: 'hours', label: '阅读时段', hint: '24 小时阅读分布' },
  { key: 'dayparts', label: '时段占比', hint: '凌晨、上午、下午、晚上' },
  { key: 'heatmap', label: '阅读热力图', hint: '全年每日阅读足迹' },
  { key: 'finished', label: '读完的书', hint: '已读完书籍封面' },
  { key: 'reading', label: '在读的书', hint: '正在阅读的书籍' },
  { key: 'status', label: '书籍状态', hint: '阅读状态比例与平均进度' },
  { key: 'daily', label: '单日时长分布', hint: '每天阅读时长区间' },
  { key: 'weekday', label: '星期分布', hint: '一周七天阅读习惯' },
  { key: 'calendar', label: '阅读日历', hint: '按日查看阅读书籍' },
  { key: 'rhythm', label: '阅读节奏', hint: '连续阅读与速度摘要' },
] as const;
type StatsModuleKey = typeof STATS_MODULES[number]['key'];
const DEFAULT_STATS_MODULES = Object.fromEntries(STATS_MODULES.map(module => [module.key, true])) as Record<StatsModuleKey, boolean>;
const STATS_MODULES_KEY = 'iread.statsModules.v1';
const STATS_VIEW_KEY = 'iread.statsView.v1';
const STATS_SCOPES: readonly SummaryScope[] = ['day', 'month', 'year', 'all'];
function readStatsView(): { scope: SummaryScope; selected: string } {
  const today = dayKey();
  try {
    const saved = JSON.parse(localStorage.getItem(STATS_VIEW_KEY) || '{}') as { scope?: unknown; selected?: unknown };
    const scope = typeof saved.scope === 'string' && (STATS_SCOPES as readonly string[]).includes(saved.scope)
      ? saved.scope as SummaryScope : 'month';
    const validSelected = typeof saved.selected === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(saved.selected) && saved.selected <= today;
    const selected = validSelected && dayKey(new Date(`${saved.selected}T12:00:00`).getTime()) === saved.selected ? saved.selected : today;
    return { scope, selected };
  } catch {
    return { scope: 'month', selected: today };
  }
}
const BOOK_COLORS = ['#0066cc', '#4b9bff', '#7d5fff', '#2bb673', '#f0a33b', '#e5607a', '#6f7a8c', '#9b6bda'];

function bookColor(bookId: string) {
  let hash = 0;
  for (const char of bookId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return BOOK_COLORS[hash % BOOK_COLORS.length];
}

function bookAuthor(book?: Book | null) {
  return book?.metadataAuthor || book?.author || '未知作者';
}

type BookPeriod = { seconds: number; chars: number; speedChars: number; speedSeconds: number; latest: number };
function period() {
  return { seconds: 0, chars: 0, notes: 0, books: new Map<string, BookPeriod>() };
}

type Period = ReturnType<typeof period>;

function summarize(sessions: ReadingSession[], annotations: Annotation[], bookmarks: number) {
  const all = period();
  const dates = new Map<string, Period>();
  const bookNotes = new Map<string, number>();
  let speedSeconds = 0;
  let speedChars = 0;
  const hours = Array<number>(24).fill(0);
  const weekdaySeconds = Array<number>(7).fill(0);
  function get(key: string) {
    if (!dates.has(key)) dates.set(key, period());
    return dates.get(key)!;
  }

  // Keep historical sessions when a book leaves the shelf. The session's dayKey
  // belongs to the recording device and must not be reinterpreted in UTC.
  const now = Date.now();
  for (const { deleted, bookId, dayKey: key, activeSeconds, startedAt, endedAt, chars } of sessions) {
    if (deleted || !Number.isFinite(activeSeconds) || activeSeconds <= 0 || activeSeconds > 86400 ||
      !Number.isFinite(startedAt) || startedAt > now || !/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
    const sessionChars = Number.isFinite(chars) ? Math.max(0, Math.round(chars ?? 0)) : 0;
    for (const p of [all, get(key.slice(0, 7)), get(key)]) {
      p.seconds += activeSeconds;
      p.chars += sessionChars;
      const book = p.books.get(bookId) ?? { seconds: 0, chars: 0, speedChars: 0, speedSeconds: 0, latest: 0 };
      book.seconds += activeSeconds;
      book.chars += sessionChars;
      if (isPlausibleReadingSpeed(sessionChars, activeSeconds)) {
        book.speedChars += sessionChars;
        book.speedSeconds += activeSeconds;
      }
      book.latest = Math.max(book.latest, endedAt || startedAt);
      p.books.set(bookId, book);
    }
    const started = new Date(startedAt);
    if (!Number.isNaN(started.getTime())) {
      weekdaySeconds[(started.getDay() + 6) % 7] += activeSeconds;
      hours[started.getHours()] += activeSeconds;
      if (isPlausibleReadingSpeed(sessionChars, activeSeconds)) {
        speedSeconds += activeSeconds;
        speedChars += sessionChars;
      }
    }
  }
  let marks = 0, thoughts = 0;
  for (const note of annotations) {
    if (note.deleted) continue;
    all.notes++;
    bookNotes.set(note.bookId, (bookNotes.get(note.bookId) ?? 0) + 1);
    if (note.type !== 'note') marks++;
    if (note.note?.trim() || (note.type === 'note' && note.text?.trim())) thoughts++;
    if (Number.isFinite(note.createdAt)) {
      const key = dayKey(note.createdAt);
      get(key).notes++;
      get(key.slice(0, 7)).notes++;
    }
  }
  const days = new Set([...dates].filter(([key, p]) => key.length === 10 && p.seconds >= minute).map(([key]) => key));
  const read = [...all.books.values()].filter(b => b.seconds >= minute).length;
  const speed = speedSeconds > 0 ? Math.round(speedChars / speedSeconds * 60) : null;
  return { all, dates, days, read, marks, thoughts, bookmarks, speed, hours, weekdaySeconds, bookNotes };
}

async function loadStats(database: typeof db) {
  const [sessions, notes, bookmarks, progress, collections] = await Promise.all([
    database.sessions.toArray(), database.annotations.toArray(),
    database.bookmarks.toArray(), database.progress.toArray(), database.collections.toArray(),
  ]);
  const bookmarkRows = bookmarks.filter(bookmark => !bookmark.deleted);
  return {
    ...summarize(sessions, notes, bookmarkRows.length),
    sessions, annotations: notes, bookmarkRows, progress,
    collections: collections.filter(collection => !collection.deleted),
  };
}

function shiftDate(key: string, days: number) {
  const date = new Date(`${key}T12:00:00`);
  return dayKey(date.setDate(date.getDate() + days));
}

function streak(days: Set<string>, today: string) {
  let cursor = days.has(today) ? today : shiftDate(today, -1);
  let count = 0;
  while (days.has(cursor)) {
    count++;
    cursor = shiftDate(cursor, -1);
  }
  return count;
}

function longestStreak(days: Set<string>) {
  let longest = 0, run = 0, previous = '';
  for (const day of [...days].sort()) {
    if (previous) {
      const gap = (new Date(`${day}T12:00:00`).getTime() - new Date(`${previous}T12:00:00`).getTime()) / 86400000;
      run = gap === 1 ? run + 1 : 1;
    } else run = 1;
    longest = Math.max(longest, run);
    previous = day;
  }
  return longest;
}

function averageStartHour(sessions: ReadingSession[], fallback = null as number | null) {
  let sin = 0, cos = 0, weight = 0;
  for (const session of sessions) {
    if (session.deleted || !Number.isFinite(session.activeSeconds) || session.activeSeconds <= 0 ||
      !Number.isFinite(session.startedAt)) continue;
    const date = new Date(session.startedAt);
    if (Number.isNaN(date.getTime())) continue;
    const hour = date.getHours() + date.getMinutes() / 60;
    const radians = hour / 24 * Math.PI * 2;
    sin += Math.sin(radians) * session.activeSeconds;
    cos += Math.cos(radians) * session.activeSeconds;
    weight += session.activeSeconds;
  }
  if (!weight) return fallback;
  return (Math.atan2(sin, cos) / (Math.PI * 2) * 24 + 24) % 24;
}

function buildHeatCells(dates: Map<string, Period>, year: number, today: string) {
  const cells: ({ key: string; seconds: number; future: boolean } | null)[] = [];
  const first = new Date(year, 0, 1);
  const startOffset = (first.getDay() + 6) % 7;
  for (let i = 0; i < startOffset; i++) cells.push(null);
  for (let date = new Date(year, 0, 1); date.getFullYear() === year; date.setDate(date.getDate() + 1)) {
    const key = dayKey(date.getTime());
    cells.push({ key, seconds: dates.get(key)?.seconds ?? 0, future: key > today });
  }
  while (cells.length % 7) cells.push(null);
  return cells;
}

function heat(seconds: number) {
  const minutes = seconds / minute;
  return minutes < 1 ? 0 : minutes < 15 ? 1 : minutes < 30 ? 2 : minutes < 60 ? 3 : minutes <= 120 ? 4 : 5;
}

const numberFormat = new Intl.NumberFormat('zh-CN');
function formatCount(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10000) return `${(value / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return numberFormat.format(Math.round(value));
}

function bookSpeed(book: BookPeriod | undefined) {
  if (!book || book.speedSeconds <= 0 || book.speedChars <= 0) return null;
  return Math.round(book.speedChars / book.speedSeconds * 60);
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type YearReport = {
  seconds: number;
  chars: number;
  notes: number;
  days: number;
  readBooks: number;
  longest: number;
  monthly: number[];
  books: Map<string, BookPeriod>;
  weekdays: number[];
  hours: number[];
};

function buildYearReport(sessions: ReadingSession[], dates: Map<string, Period>, year: number): YearReport {
  const monthly = Array<number>(12).fill(0);
  const weekdays = Array<number>(7).fill(0);
  const hours = Array<number>(24).fill(0);
  const daySeconds = new Map<string, number>();
  const books = new Map<string, BookPeriod>();
  const now = Date.now();
  let seconds = 0, chars = 0;
  for (const session of sessions) {
    if (session.deleted || !Number.isFinite(session.activeSeconds) || session.activeSeconds <= 0 ||
      session.activeSeconds > 86400 || !Number.isFinite(session.startedAt) || session.startedAt > now ||
      !/^\d{4}-\d{2}-\d{2}$/.test(session.dayKey) || !session.dayKey.startsWith(`${year}-`)) continue;
    const sessionChars = Number.isFinite(session.chars) ? Math.max(0, Math.round(session.chars ?? 0)) : 0;
    seconds += session.activeSeconds;
    chars += sessionChars;
    const monthIndex = Number(session.dayKey.slice(5, 7)) - 1;
    if (monthIndex >= 0 && monthIndex < 12) monthly[monthIndex] += session.activeSeconds;
    daySeconds.set(session.dayKey, (daySeconds.get(session.dayKey) ?? 0) + session.activeSeconds);
    const book = books.get(session.bookId) ?? { seconds: 0, chars: 0, speedChars: 0, speedSeconds: 0, latest: 0 };
    book.seconds += session.activeSeconds;
    book.chars += sessionChars;
    if (isPlausibleReadingSpeed(sessionChars, session.activeSeconds)) {
      book.speedChars += sessionChars;
      book.speedSeconds += session.activeSeconds;
    }
    book.latest = Math.max(book.latest, session.endedAt || session.startedAt);
    books.set(session.bookId, book);
    const started = new Date(session.startedAt);
    if (!Number.isNaN(started.getTime())) {
      weekdays[(started.getDay() + 6) % 7] += session.activeSeconds;
      hours[started.getHours()] += session.activeSeconds;
    }
  }
  let notes = 0;
  for (const [key, value] of dates) {
    if (key.length === 10 && key.startsWith(`${year}-`)) notes += value.notes;
  }
  const activeDays = [...daySeconds].filter(([, value]) => value >= minute).map(([key]) => key).sort();
  let longest = 0, run = 0, previous = '';
  for (const key of activeDays) {
    if (previous) {
      const gap = (new Date(`${key}T12:00:00`).getTime() - new Date(`${previous}T12:00:00`).getTime()) / 86400000;
      run = gap === 1 ? run + 1 : 1;
    } else run = 1;
    longest = Math.max(longest, run);
    previous = key;
  }
  return {
    seconds, chars, notes, days: activeDays.length, readBooks: [...books.values()].filter(book => book.seconds >= minute).length,
    longest, monthly, books, weekdays, hours,
  };
}

function Ranking({ period, books, onDetail }: {
  period: Period; books: Book[]; onDetail?: (bookId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const bookMap = new Map(books.map(book => [book.id, book]));
  const ranked = [...period.books].sort(([, a], [, b]) => b.seconds - a.seconds || b.latest - a.latest);
  if (!ranked.length) return <p className="rs-empty">这段时间还没有阅读记录</p>;
  return <>
    <ol className="rs-list">
      {ranked.slice(0, expanded ? ranked.length : 10).map(([id, item], index) => {
        const share = period.seconds ? item.seconds / period.seconds * 100 : 0;
        const book = bookMap.get(id);
        const title = book?.title || '书架外的书籍';
        return <li key={id} className="rs-rank-item">
          <span className={`rs-index${index < 3 ? ' is-top' : ''}`}>{index + 1}</span>
          <button type="button" className="rs-rank-cover" onClick={() => onDetail?.(id)} aria-label={`查看《${title}》统计`}>
            {book?.cover ? <img src={book.cover} alt="" /> : <span>{title.slice(0, 1)}</span>}
          </button>
          <div className="rs-rank-main">
            <div className="rs-rank-head">
              <button type="button" className="rs-title" title={title} onClick={() => onDetail?.(id)}>{title}</button>
              <strong>{compactDuration(item.seconds)}</strong>
            </div>
            <div className="rs-rank-meta">
              <small>{bookAuthor(book)}</small>
              <small>{formatCount(item.chars)} 字 · {share < 1 ? '<1' : Math.round(share)}%</small>
            </div>
            <span className="rs-track" aria-hidden="true"><span style={{ width: `${Math.max(share, share > 0 ? 2 : 0)}%` }} /></span>
          </div>
        </li>;
      })}
    </ol>
    {ranked.length > 10 && <button className="rs-link rs-more" onClick={() => setExpanded(!expanded)}>{expanded ? '只看前 10 本' : `查看全部 ${ranked.length} 本`}</button>}
  </>;
}

function HabitBars({ values, labels, caption }: { values: number[]; labels: string[]; caption: string }) {
  const max = Math.max(...values, 1);
  return <div className="rs-bars" role="img" aria-label={caption}>
    {values.map((value, index) => <div key={index} className="rs-bar-col">
      <span className={`rs-bar${value > 0 && value === max ? ' is-peak' : ''}`} style={{ height: `${value > 0 ? Math.max(6, value / max * 100) : 0}%` }} title={`${labels[index]} ${formatDuration(value)}`} />
      <small>{labels[index]}</small>
    </div>)}
  </div>;
}

function ValueBars({ values, labels, caption, formatValue = (value: number) => String(value) }: {
  values: number[]; labels: string[]; caption: string; formatValue?: (value: number) => string;
}) {
  const max = Math.max(...values, 1);
  return <div className="rs-bars rs-value-bars" role="img" aria-label={caption}>
    {values.map((value, index) => <div key={index} className="rs-bar-col">
      <small className="rs-bar-count">{formatValue(value)}</small>
      <span className={`rs-bar${value > 0 && value === max ? ' is-peak' : ''}`} style={{ height: `${value > 0 ? Math.max(8, value / max * 100) : 0}%` }} title={`${labels[index]}：${formatValue(value)}`} />
      <small>{labels[index]}</small>
    </div>)}
  </div>;
}

function YearHeatmap({ dates, year, today, dailyGoalSeconds = 0 }: { dates: Map<string, Period>; year: number; today: string; dailyGoalSeconds?: number }) {
  const cells = buildHeatCells(dates, year, today);
  return <div className="rs-heatmap-wrap">
    <div className="rs-heat-weekdays" aria-hidden="true">{weekdays.map(day => <span key={day}>{day}</span>)}</div>
    <div className="rs-heatmap" role="img" aria-label={`${year} 年阅读热力图`}>
      {cells.map((cell, index) => {
        if (!cell) return <span key={`empty-${index}`} className="rs-heat-cell is-empty" />;
        const metGoal = !cell.future && dailyGoalSeconds > 0 && cell.seconds >= dailyGoalSeconds;
        return <span key={cell.key} className={`rs-heat-cell${cell.future ? ' is-future' : ''}${metGoal ? ' is-goal-met' : ''}`}
            data-heat={cell.future ? 0 : heat(cell.seconds)}
            title={`${cell.key}：${formatDuration(cell.seconds)}${metGoal ? '，已达成每日目标' : ''}`}
            aria-label={`${cell.key}，阅读 ${formatDuration(cell.seconds)}${metGoal ? '，已达成每日目标' : ''}`} />;
      })}
    </div>
  </div>;
}

function BookGrid({ books, progress, empty }: {
  books: Book[]; progress: Map<string, number>; empty: string;
}) {
  if (!books.length) return <p className="rs-empty">{empty}</p>;
  return <div className="rs-book-grid">
    {books.map(book => {
      const percent = Math.round((progress.get(book.id) ?? 0) * 100);
      const done = book.status === 'finished' || percent >= 100;
      return <article key={book.id} className="rs-book">
        <span className="rs-book-cover">
          {book.cover ? <img src={book.cover} alt="" /> : <span>{book.title.slice(0, 1)}</span>}
        </span>
        <strong title={book.title}>{book.title}</strong>
        <small>{bookAuthor(book)}</small>
        <span className={`rs-book-progress${done ? ' is-done' : ''}`}>{done ? '已读完' : `在读 ${percent}%`}</span>
      </article>;
    })}
  </div>;
}

function AnnualReport({ year, years, books, sessions, dates, goals, onYear, onClose }: {
  year: number; years: number[]; books: Book[]; sessions: ReadingSession[]; dates: Map<string, Period>; goals?: ReadingGoalSettings;
  onYear: (year: number) => void; onClose: () => void;
}) {
  const report = buildYearReport(sessions, dates, year);
  const shelf = books.filter(book => !book.deleted);
  const reportPeriod: Period = { seconds: report.seconds, chars: report.chars, notes: report.notes, books: report.books };
  const topBooks = [...report.books].sort(([, a], [, b]) => b.seconds - a.seconds).slice(0, 6);
  const titleOf = (id: string) => books.find(book => book.id === id)?.title || '书架外的书籍';
  const dailyGoalMinutes = Math.max(0, Number(goals?.dailyMinutes) || 0);
  const weeklyGoalDays = Math.min(7, Math.max(0, Number(goals?.weeklyDays) || 0));
  const yearlyGoalBooks = Math.max(0, Number(goals?.yearlyBooks) || 0);
  const dailyGoalDays = dailyGoalMinutes > 0 ? [...dates].filter(([key, value]) => key.length === 10 && key.startsWith(`${year}-`) && value.seconds >= dailyGoalMinutes * 60).length : 0;
  const weekDays = new Map<string, number>();
  for (const [key, value] of dates) {
    if (key.length !== 10 || !key.startsWith(`${year}-`) || value.seconds < 60) continue;
    const date = new Date(`${key}T12:00:00`);
    const monday = shiftDate(key, -(date.getDay() + 6) % 7);
    weekDays.set(monday, (weekDays.get(monday) ?? 0) + 1);
  }
  const weeklyGoalWeeks = weeklyGoalDays > 0 ? [...weekDays.values()].filter(count => count >= weeklyGoalDays).length : 0;
  const yearlyFinished = books.filter(book => {
    if (book.deleted || book.status !== 'finished') return false;
    const finishedAt = book.finishedAt ?? book.lastOpenedAt ?? book.updatedAt;
    return Number.isFinite(finishedAt) && new Date(finishedAt).getFullYear() === year;
  }).length;
  const goalItems = [
    ...(dailyGoalMinutes > 0 ? [{ label: '每日阅读', value: `${dailyGoalDays} 天达标`, hint: `目标 ${dailyGoalMinutes} 分钟` }] : []),
    ...(weeklyGoalDays > 0 ? [{ label: '每周阅读', value: `${weeklyGoalWeeks} 周达标`, hint: `目标 ${weeklyGoalDays} 天/周` }] : []),
    ...(yearlyGoalBooks > 0 ? [{ label: '年度读完', value: `${yearlyFinished}/${yearlyGoalBooks} 本`, hint: `${year} 年` }] : []),
  ];
  const exportMarkdown = () => {
    const lines = [
      `# ${year} 年度阅读报告`, '',
      `- 阅读时长：${formatDuration(report.seconds)}`,
      `- 阅读天数：${report.days} 天（最长连续 ${report.longest} 天）`,
      `- 累计阅读书籍：${report.readBooks} 本`,
      `- 笔记数量：${report.notes} 条`,
      `- 阅读字数：${formatCount(report.chars)} 字`, '',
      '## 月度阅读时长',
      ...report.monthly.map((value, index) => `- ${index + 1} 月：${formatDuration(value)}`), '',
      ...(goalItems.length ? ['## 阅读目标', ...goalItems.map(item => `- ${item.label}：${item.value}（${item.hint}）`), ''] : []),
      '## 年度书单',
      ...topBooks.map(([id, book], index) => `${index + 1}. 《${titleOf(id)}》 — ${formatDuration(book.seconds)}`), '',
      `导出时间：${new Date().toLocaleString('zh-CN')}`,
    ];
    download(`iread-report-${year}.md`, lines.join('\n'), 'text/markdown;charset=utf-8');
  };
  const saveImage = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1080; canvas.height = 1440;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#fbfaf6'; ctx.fillRect(0, 0, 1080, 1440);
    const margin = 90;
    ctx.fillStyle = '#111111'; ctx.fillRect(margin, 116, 10, 110);
    ctx.fillStyle = '#1c1c1c'; ctx.font = '700 56px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText(`${year} 年度阅读报告`, margin + 30, 116);
    ctx.fillStyle = '#77736b'; ctx.font = '28px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText('iRead · 一年读过的书与时间', margin + 30, 194);
    const stats: [string, string][] = [
      ['阅读时长', formatDuration(report.seconds)],
      ['阅读天数', `${report.days} 天`],
      ['累计阅读', `${report.readBooks} 本`],
      ['笔记', `${report.notes} 条`],
      ['阅读字数', `${formatCount(report.chars)} 字`],
      ['最长连续', `${report.longest} 天`],
    ];
    stats.forEach(([label, value], index) => {
      const col = index % 3, row = Math.floor(index / 3);
      const x = margin + col * 300, y = 330 + row * 130;
      ctx.fillStyle = '#77736b'; ctx.font = '26px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
      ctx.fillText(label, x, y);
      ctx.fillStyle = '#1c1c1c'; ctx.font = '700 40px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
      ctx.fillText(value, x, y + 42);
    });
    const maxMonth = Math.max(...report.monthly, 1);
    const chartX = margin, chartY = 640, chartW = 900, chartH = 260;
    ctx.fillStyle = '#77736b'; ctx.font = '30px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText('月度阅读时长', chartX, 590);
    report.monthly.forEach((value, index) => {
      const width = chartW / 12;
      const height = Math.max(value > 0 ? 6 : 0, value / maxMonth * chartH);
      ctx.fillStyle = '#111111';
      ctx.fillRect(chartX + index * width + 14, chartY + chartH - height, width - 28, height);
      ctx.fillStyle = '#77736b'; ctx.font = '20px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
      ctx.fillText(`${index + 1}`, chartX + index * width + width / 2 - 5, chartY + chartH + 14);
    });
    if (goalItems.length) {
      ctx.fillStyle = '#1c1c1c'; ctx.font = '22px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
      ctx.fillText(goalItems.map(item => `${item.label} ${item.value}`).join('  ·  '), margin, 948);
    }
    ctx.fillStyle = '#1c1c1c'; ctx.font = '700 32px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText('年度书单', margin, 1010);
    ctx.font = '28px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    topBooks.forEach(([id, book], index) => {
      const title = titleOf(id);
      ctx.fillStyle = '#1c1c1c'; ctx.fillText(`${index + 1}. ${title.length > 22 ? `${title.slice(0, 22)}…` : title}`, margin, 1068 + index * 46);
      ctx.textAlign = 'right'; ctx.fillStyle = '#77736b'; ctx.fillText(formatDuration(book.seconds), 1080 - margin, 1068 + index * 46); ctx.textAlign = 'left';
    });
    ctx.fillStyle = '#77736b'; ctx.font = '24px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText(`导出时间：${new Date().toLocaleDateString('zh-CN')}`, margin, 1370);
    ctx.fillStyle = '#111111'; ctx.font = '700 28px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'; ctx.textAlign = 'right'; ctx.fillText('iRead', 1080 - margin, 1370); ctx.textAlign = 'left';
    canvas.toBlob(blob => { if (blob) downloadBlob(blob, `iread-report-${year}.png`); }, 'image/png');
  };
  const hourBuckets = Array.from({ length: 6 }, (_, index) => report.hours.slice(index * 4, index * 4 + 4).reduce((sum, value) => sum + value, 0));
  return <section className="page-content reading-stats reading-report">
    <div className="subpage-wrap"><button type="button" className="subpage-back" onClick={onClose}><Icon name="back" size={16} />返回统计</button></div>
    <div className="page-heading">
      <div><h1>{year} 年度阅读报告</h1><p className="muted">这一年的阅读时间、习惯与书单</p></div>
      <div className="report-actions">
        <CustomSelect label="报告年份" value={String(year)} options={years.map(item => ({ value: String(item), label: `${item} 年` }))}
          onChange={value => onYear(Number(value))} />
        <button type="button" onClick={saveImage}>保存图片</button>
        <button type="button" onClick={exportMarkdown}>导出 Markdown</button>
      </div>
    </div>
    <div className="rs-cards report-cards">
      <div className="rs-card rs-total"><span>年度阅读时长</span><strong>{formatDuration(report.seconds)}</strong><small>{year} 年累计</small></div>
      <div className="rs-card"><span>阅读天数</span><strong>{report.days} 天</strong><small>最长连续 {report.longest} 天</small></div>
      <div className="rs-card"><span>累计阅读书籍</span><strong>{report.readBooks} 本</strong><small>按满 1 分钟计入</small></div>
      <div className="rs-card"><span>笔记数量</span><strong>{report.notes} 条</strong><small>划线、想法与书签</small></div>
      <div className="rs-card"><span>阅读字数</span><strong>{formatCount(report.chars)} 字</strong><small>按读完章节累计</small></div>
    </div>
    {!report.seconds && !report.notes && <p className="rs-empty">这一年还没有阅读记录。</p>}
    {goalItems.length > 0 && <section className="rs-panel report-goals"><div className="rs-row"><h2>阅读目标</h2><small>{year} 年</small></div>
      <div className="rs-detail-grid">{goalItems.map(item => <div key={item.label}><span>{item.label}</span><strong>{item.value}</strong><small>{item.hint}</small></div>)}</div>
    </section>}
    <section className="rs-panel"><div className="rs-row"><h2>月度阅读时长</h2><small className="rs-caption">{year} 年</small></div>
      <HabitBars values={report.monthly} labels={report.monthly.map((_, i) => `${i + 1}`)} caption={`${year} 年月度阅读时长`} /></section>
    <section className="rs-panel rs-habits"><div className="rs-row"><h2>阅读习惯</h2><small className="rs-caption">{year} 年</small></div>
      <div className="rs-habit-grid"><div><h3>星期</h3><HabitBars values={report.weekdays} labels={weekdays} caption={`${year} 年按星期的阅读时长`} /></div>
        <div><h3>时段</h3><HabitBars values={hourBuckets} labels={['0-4', '4-8', '8-12', '12-16', '16-20', '20-24']} caption={`${year} 年按时段的阅读时长`} /></div></div></section>
    <section className="rs-panel"><div className="rs-row"><h2>年度书单</h2></div><Ranking period={reportPeriod} books={shelf} /></section>
  </section>;
}

export function Stats({ books, goals, onOpenSettings, initialReportYear, onReportOpened, initialBookId, onBookOpened }: { books: Book[]; goals?: ReadingGoalSettings; onOpenSettings?: () => void; initialReportYear?: number | null; onReportOpened?: () => void; initialBookId?: string | null; onBookOpened?: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof loadStats>> | null>(null);
  const [failed, setFailed] = useState(false);
  const [today, setToday] = useState(() => dayKey());
  const [selected, setSelected] = useState(() => readStatsView().selected);
  const [summaryScope, setSummaryScope] = useState<SummaryScope>(() => readStatsView().scope);
  const [detailId, setDetailId] = useState('');
  const [reportYear, setReportYear] = useState<number | null>(null);
  useEffect(() => {
    if (initialReportYear == null) return;
    setReportYear(initialReportYear);
    onReportOpened?.();
  }, [initialReportYear, onReportOpened]);
  useEffect(() => {
    if (!initialBookId) return;
    setDetailId(initialBookId);
    onBookOpened?.();
  }, [initialBookId, onBookOpened]);
  const [configOpen, setConfigOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerSelected, setManagerSelected] = useState<Set<string>>(new Set());
  const [managerTarget, setManagerTarget] = useState('');
  const [managerMessage, setManagerMessage] = useState('');
  const [visibleModules, setVisibleModules] = useState<Record<StatsModuleKey, boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STATS_MODULES_KEY) || '{}') as Partial<Record<StatsModuleKey, boolean>>;
      return { ...DEFAULT_STATS_MODULES, ...saved };
    } catch {
      return DEFAULT_STATS_MODULES;
    }
  });
  const mobile = useIsMobile();
  const database = db;
  useEffect(() => { try { localStorage.setItem(STATS_MODULES_KEY, JSON.stringify(visibleModules)); } catch { /* ignore storage failures */ } }, [visibleModules]);
  useEffect(() => {
    try { localStorage.setItem(STATS_VIEW_KEY, JSON.stringify({ scope: summaryScope, selected })); } catch { /* ignore storage failures */ }
  }, [summaryScope, selected]);
  useEffect(() => {
    const sub = liveQuery(() => loadStats(database)).subscribe({ next: setData, error: () => setFailed(true) });
    return () => sub.unsubscribe();
  }, [database]);
  useEffect(() => {
    const next = new Date();
    const id = window.setTimeout(() => setToday(dayKey()), next.setHours(24, 0, 0, 0) - Date.now() + 100);
    return () => window.clearTimeout(id);
  }, [today]);

  if (!data) return <section className="page-content"><h1>阅读统计</h1>
    {failed ? <p role="alert">无法读取阅读记录，请重新打开统计页。</p> : <p role="status">正在读取记录…</p>}
  </section>;

  const { all, dates, days, read, marks, thoughts, bookmarks, speed, hours, weekdaySeconds, bookNotes } = data;
  const shelf = books.filter(book => !book.deleted);
  const currentYear = Number(today.slice(0, 4));
  const dailyGoalSeconds = Math.max(0, Number(goals?.dailyMinutes) || 0) * 60;
  const scopePrefix = summaryScope === 'day' ? selected : summaryScope === 'month' ? selected.slice(0, 7) : summaryScope === 'year' ? selected.slice(0, 4) : '';
  const scopeMatch = (key: string) => summaryScope === 'all' || (summaryScope === 'day' ? key === selected : key.startsWith(scopePrefix));
  const summarySessions = data.sessions.filter(session => !session.deleted && scopeMatch(session.dayKey));
  const summaryAnnotations = data.annotations.filter(note => !note.deleted && Number.isFinite(note.createdAt) && scopeMatch(dayKey(note.createdAt)));
  const summaryBookmarkCount = data.bookmarkRows.filter(bookmark => Number.isFinite(bookmark.createdAt) && scopeMatch(dayKey(bookmark.createdAt))).length;
  const summaryStats = summarize(summarySessions, summaryAnnotations, summaryBookmarkCount);
  const summaryLongest = longestStreak(summaryStats.days);
  const summaryAverageDay = summaryStats.days.size ? summaryStats.all.seconds / summaryStats.days.size : 0;
  const summaryScopeLabel = summaryScope === 'all' ? '全部记录'
    : summaryScope === 'year' ? `${selected.slice(0, 4)} 年`
      : summaryScope === 'month' ? `${selected.slice(0, 4)} 年 ${Number(selected.slice(5, 7))} 月` : selected;
  const dayScope = summaryScope === 'day';
  const showTrend = summaryScope === 'year';
  const showHeatmap = summaryScope === 'year';
  const showCalendar = summaryScope === 'month';
  const showDaily = summaryScope !== 'day';
  const showWeekday = summaryScope !== 'day';
  const showRhythm = summaryScope !== 'day';
  const showStatus = summaryScope === 'all';
  const bookMap = new Map(books.map(book => [book.id, book]));
  const collectionNames = new Map(data.collections.map(collection => [collection.id, collection.name]));
  const progressMap = new Map(data.progress.filter(progress => !progress.deleted).map(progress => [progress.bookId, progress.fraction]));
  const statsNow = Date.now();
  const validSessions = summarySessions.filter(session => !session.deleted && Number.isFinite(session.activeSeconds) && session.activeSeconds > 0 &&
    session.activeSeconds <= 86400 && Number.isFinite(session.startedAt) && session.startedAt <= statsNow &&
    /^\d{4}-\d{2}-\d{2}$/.test(session.dayKey));
  const finishedBooks = shelf.filter(book => book.status === 'finished' || (progressMap.get(book.id) ?? 0) >= .995);
  const scopedFinishedBooks = finishedBooks.filter(book => {
    if (summaryScope === 'all') return true;
    const finishedAt = book.finishedAt ?? book.lastOpenedAt ?? book.updatedAt;
    return Number.isFinite(finishedAt) && scopeMatch(dayKey(finishedAt));
  });
  const summaryFinished = scopedFinishedBooks.length;
  const readingCandidates = shelf.filter(book => !finishedBooks.includes(book) && (book.status === 'reading' || (progressMap.get(book.id) ?? 0) > 0))
    .filter(book => summaryScope === 'all' || summaryStats.all.books.has(book.id));
  const readingBooks = readingCandidates.sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt)).slice(0, 8);
  const readingCount = readingCandidates.length;
  const statusOptions: [Book['status'] | 'want', string][] = [['want', '想读'], ['reading', '在读'], ['finished', '已读'], ['shelved', '搁置'], ['dropped', '弃读']];
  const statusRows = statusOptions.map(([key, label]) => ({ key, label, count: shelf.filter(book => (book.status || 'want') === key).length }));
  const statusTotal = Math.max(1, shelf.length);
  const prefWeights = new Map<string, number>();
  for (const [id, item] of summaryStats.all.books) {
    const book = bookMap.get(id);
    if (!book) continue;
    const category = (book.collectionId && collectionNames.get(book.collectionId)) || book.tags?.[0] || '未分类';
    prefWeights.set(category, (prefWeights.get(category) ?? 0) + item.seconds);
  }
  const prefTotal = Math.max(1, [...prefWeights.values()].reduce((sum, value) => sum + value, 0));
  const preferences = [...prefWeights].sort(([, a], [, b]) => b - a).slice(0, 5)
    .map(([name, seconds]) => ({ name, seconds, percent: seconds / prefTotal * 100 }));
  const authorWeights = new Map<string, number>();
  for (const [id, item] of summaryStats.all.books) {
    const author = bookAuthor(bookMap.get(id));
    authorWeights.set(author, (authorWeights.get(author) ?? 0) + item.seconds);
  }
  const authorTotal = Math.max(1, [...authorWeights.values()].reduce((sum, value) => sum + value, 0));
  const authors = [...authorWeights].sort(([, a], [, b]) => b - a).slice(0, 14)
    .map(([name, seconds]) => ({ name, seconds, share: seconds / authorTotal }));
  const selectedYear = Number(selected.slice(0, 4));
  const yearTrend = buildYearReport(summarySessions, summaryStats.dates, selectedYear);
  const longest = summaryLongest;
  const todaySeconds = dates.get(today)?.seconds ?? 0;
  const averageDay = days.size ? all.seconds / days.size : 0;
  const averageSession = validSessions.length ? summaryStats.all.seconds / validSessions.length : 0;
  const averageStart = averageStartHour(validSessions);
  const scopedHours = summaryStats.hours;
  const nightSeconds = scopedHours.slice(22).reduce((sum, value) => sum + value, 0) + scopedHours.slice(0, 6).reduce((sum, value) => sum + value, 0);
  const nightShare = summaryStats.all.seconds ? nightSeconds / summaryStats.all.seconds * 100 : 0;
  const peakHour = scopedHours.indexOf(Math.max(...scopedHours));
  const dayparts = [
    { label: '凌晨', values: scopedHours.slice(0, 6) },
    { label: '上午', values: scopedHours.slice(6, 12) },
    { label: '下午', values: scopedHours.slice(12, 18) },
    { label: '晚上', values: scopedHours.slice(18, 24) },
  ].map(part => ({ label: part.label, seconds: part.values.reduce((sum, value) => sum + value, 0) }));
  const daypartTotal = Math.max(1, dayparts.reduce((sum, part) => sum + part.seconds, 0));
  const activeDaySeconds = [...summaryStats.days].map(key => summaryStats.dates.get(key)?.seconds ?? 0);
  const dailyBuckets = [
    { label: '<30分', test: (value: number) => value < 1800 },
    { label: '30-60分', test: (value: number) => value >= 1800 && value < 3600 },
    { label: '1-2小时', test: (value: number) => value >= 3600 && value < 7200 },
    { label: '2-3小时', test: (value: number) => value >= 7200 && value < 10800 },
    { label: '3小时+', test: (value: number) => value >= 10800 },
  ].map(bucket => ({ label: bucket.label, count: activeDaySeconds.filter(bucket.test).length }));
  const scopedWeekday = summaryStats.weekdaySeconds;
  const weekdayTotal = scopedWeekday.reduce((sum, value) => sum + value, 0);
  const peakWeekday = weekdayTotal > 0 ? scopedWeekday.indexOf(Math.max(...scopedWeekday)) : -1;
  const workdayAverage = scopedWeekday.slice(0, 5).reduce((sum, value) => sum + value, 0) / 5;
  const weekendAverage = scopedWeekday.slice(5).reduce((sum, value) => sum + value, 0) / 2;
  const weekShare = weekdayTotal ? scopedWeekday[peakWeekday] / weekdayTotal * 100 : 0;
  const progressValues = shelf.map(book => progressMap.get(book.id) ?? 0).filter(value => value > 0);
  const averageProgress = progressValues.length ? progressValues.reduce((sum, value) => sum + value, 0) / progressValues.length * 100 : 0;
  const monday = shiftDate(today, -(new Date().getDay() + 6) % 7);
  const week = weekdays.reduce((sum, _, i) => sum + (dates.get(shiftDate(monday, i))?.seconds ?? 0), 0);
  const monthKey = selected.slice(0, 7);
  const [year, month, day] = selected.split('-').map(Number);
  const periodPrevLabel = summaryScope === 'day' ? '前一天' : summaryScope === 'month' ? '上个月' : '上一年';
  const periodNextLabel = summaryScope === 'day' ? '后一天' : summaryScope === 'month' ? '下个月' : '下一年';
  const periodNextDisabled = summaryScope === 'day' ? selected >= today : summaryScope === 'month' ? monthKey >= today.slice(0, 7) : year >= currentYear;
  const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const length = new Date(year, month, 0).getDate();
  const label = summaryScopeLabel;
  const current = summaryStats.all;
  const hourBuckets = Array.from({ length: 6 }, (_, index) => scopedHours.slice(index * 4, index * 4 + 4).reduce((sum, value) => sum + value, 0));
  const detail = detailId ? summaryStats.all.books.get(detailId) : undefined;
  const detailBook = books.find(book => book.id === detailId);
  const detailTitle = detailBook?.title || '书架外的书籍';
  const detailFixed = detailBook?.format === 'pdf' || detailBook?.format === 'cbz';
  const dayRows = [...dates].filter(([key]) => key.length === 10).sort(([a], [b]) => a.localeCompare(b));
  const dayBookRows = (item?: Period) => item ? [...item.books]
    .filter(([, book]) => book.seconds > 0)
    .sort(([, a], [, b]) => b.seconds - a.seconds)
    .map(([bookId, book]) => ({
      bookId,
      title: bookMap.get(bookId)?.title || '未知书籍',
      seconds: book.seconds,
      color: bookColor(bookId),
    })) : [];
  const selectedDayBooks = dayBookRows(summaryStats.dates.get(selected)).slice(0, 6);
  const selectedDayMax = Math.max(...selectedDayBooks.map(book => book.seconds), 1);
  const calendarLaneBooks = (() => {
    const rows = new Map<string, { bookId: string; title: string; color: string; seconds: number }>();
    for (let dayNumber = 1; dayNumber <= length; dayNumber++) {
      const item = summaryStats.dates.get(`${monthKey}-${String(dayNumber).padStart(2, '0')}`);
      if (!item) continue;
      for (const [bookId, book] of item.books) {
        if (book.seconds <= 0) continue;
        let row = rows.get(bookId);
        if (!row) {
          row = { bookId, title: bookMap.get(bookId)?.title || '未知书籍', color: bookColor(bookId), seconds: 0 };
          rows.set(bookId, row);
        }
        row.seconds += book.seconds;
      }
    }
    return [...rows.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 8);
  })();

  const managementMap = new Map<string, { bookId: string; seconds: number; sessions: number; notes: number; bookmarks: number; latest: number }>();
  const management = (bookId: string) => {
    let row = managementMap.get(bookId);
    if (!row) {
      row = { bookId, seconds: 0, sessions: 0, notes: 0, bookmarks: 0, latest: 0 };
      managementMap.set(bookId, row);
    }
    return row;
  };
  for (const session of data.sessions) {
    if (session.deleted || !Number.isFinite(session.activeSeconds) || session.activeSeconds <= 0) continue;
    const row = management(session.bookId);
    row.seconds += session.activeSeconds;
    row.sessions++;
    row.latest = Math.max(row.latest, session.endedAt || session.startedAt);
  }
  for (const note of data.annotations) {
    if (note.deleted) continue;
    management(note.bookId).notes++;
  }
  for (const bookmark of data.bookmarkRows) {
    if (bookmark.deleted) continue;
    management(bookmark.bookId).bookmarks++;
  }
  for (const progress of data.progress) {
    if (!progress.deleted) management(progress.bookId);
  }
  const managementRows = [...managementMap.values()]
    .map(row => ({ ...row, book: bookMap.get(row.bookId) }))
    .sort((a, b) => b.seconds - a.seconds || b.latest - a.latest || (a.book?.title || '').localeCompare(b.book?.title || ''));
  const selectedManagementRows = managementRows.filter(row => managerSelected.has(row.bookId));
  const effectiveManagerTarget = managerSelected.has(managerTarget) ? managerTarget : selectedManagementRows[0]?.bookId || '';
  const targetManagementRow = managementRows.find(row => row.bookId === effectiveManagerTarget);
  function openManager() {
    setManagerSelected(new Set());
    setManagerTarget('');
    setManagerMessage('');
    setManagerOpen(true);
  }
  function toggleManagerRow(bookId: string, checked: boolean) {
    setManagerSelected(previous => {
      const next = new Set(previous);
      if (checked) next.add(bookId); else next.delete(bookId);
      return next;
    });
  }
  async function deleteSelectedManagement() {
    if (!selectedManagementRows.length) return;
    if (!await confirmDialog({
      title: '删除阅读记录',
      message: `将删除所选 ${selectedManagementRows.length} 本书的阅读进度、笔记、书签和统计记录。书籍本身会保留，此操作无法恢复。`,
      confirmText: '删除记录', danger: true,
    })) return;
    for (const row of selectedManagementRows) await deleteBookRecords(row.bookId);
    setManagerSelected(new Set());
    setManagerTarget('');
    setManagerMessage(`已删除 ${selectedManagementRows.length} 本书的阅读记录`);
  }
  async function mergeSelectedManagement() {
    if (selectedManagementRows.length < 2 || !effectiveManagerTarget) return;
    const target = targetManagementRow;
    if (!target) return;
    if (!await confirmDialog({
      title: '合并阅读记录',
      message: `将把所选 ${selectedManagementRows.length} 本书的阅读时长、进度、笔记和书签合并到《${target.book?.title || '未知书籍'}》。其他书的统计记录会被移入这本书，书籍本身会保留。`,
      confirmText: '合并记录', danger: true,
    })) return;
    await mergeBookRecords(selectedManagementRows.map(row => row.bookId), effectiveManagerTarget);
    setManagerSelected(new Set());
    setManagerTarget(effectiveManagerTarget);
    setManagerMessage(`已把 ${selectedManagementRows.length} 本书的记录合并到《${target.book?.title || '未知书籍'}》`);
  }
  function shiftPeriod(delta: number) {
    if (summaryScope === 'day') {
      setSelected(shiftDate(selected, delta));
      return;
    }
    if (summaryScope === 'month') {
      const key = dayKey(new Date(year, month - 1 + delta, 1).getTime());
      setSelected(key.slice(0, 7) === today.slice(0, 7) ? today : key);
      return;
    }
    if (summaryScope === 'year') {
      const targetYear = year + delta;
      const lastDay = new Date(targetYear, month, 0).getDate();
      setSelected(dayKey(new Date(targetYear, month - 1, Math.min(day, lastDay)).getTime()));
    }
  }
  function showDay(key: string) {
    setSelected(key);
  }
  function exportCsv() {
    const lines = ['date,activeSeconds,minutes,notes,chars,dailyGoalMinutes,weeklyGoalDays,yearlyGoalBooks'];
    for (const [key, p] of dayRows) lines.push([key, p.seconds, (p.seconds / minute).toFixed(2), p.notes, p.chars,
      goals?.dailyMinutes ?? 0, goals?.weeklyDays ?? 0, goals?.yearlyBooks ?? 0].join(','));
    download('iread-stats.csv', lines.join('\n'), 'text/csv;charset=utf-8');
  }
  function exportJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      totals: { activeSeconds: all.seconds, readingDays: days.size, booksRead: read, notes: all.notes, chars: all.chars, speed },
      goals: { dailyMinutes: goals?.dailyMinutes ?? 0, weeklyDays: goals?.weeklyDays ?? 0, yearlyBooks: goals?.yearlyBooks ?? 0 },
      days: dayRows.map(([date, p]) => ({ date, activeSeconds: p.seconds, notes: p.notes, chars: p.chars })),
      books: [...all.books].map(([bookId, p]) => ({
        bookId, title: books.find(book => book.id === bookId)?.title || '书架外的书籍',
        activeSeconds: p.seconds, chars: p.chars, notes: bookNotes.get(bookId) ?? 0, speed: bookSpeed(p),
      })),
      weekdaySeconds,
      hourSeconds: hours,
    };
    download('iread-stats.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  }
  const hasData = dayRows.length > 0 || all.books.size > 0 || all.notes > 0;
  const exportItems = [
    {
      label: '导出 CSV', hint: hasData ? '导出按日统计与排行数据' : '还没有可导出的阅读记录',
      icon: <Icon name="download" size={18} />, disabled: !hasData, onSelect: exportCsv,
    },
    {
      label: '导出 JSON', hint: hasData ? '导出按日统计与排行数据' : '还没有可导出的阅读记录',
      icon: <Icon name="download" size={18} />, disabled: !hasData, onSelect: exportJson,
    },
  ];
  const reportYears = [...new Set([
    ...data.sessions.filter(session => !session.deleted && /^\d{4}-\d{2}-\d{2}$/.test(session.dayKey)).map(session => session.dayKey.slice(0, 4)),
    ...[...dates.keys()].filter(key => key.length >= 4 && /^\d{4}/.test(key)).map(key => key.slice(0, 4)),
    String(currentYear),
  ])].map(Number).filter(year => Number.isInteger(year)).sort((a, b) => b - a);
  const reportItems = [{
    label: '年度报告', hint: '生成的年度阅读总结、图片和 Markdown',
    icon: <Icon name="stats" size={18} />, onSelect: () => setReportYear(currentYear),
  }];
  const manageItems = [{
    label: '统计管理', hint: '删除或合并书籍的阅读记录',
    icon: <Icon name="list" size={18} />, onSelect: openManager,
  }];
  if (reportYear !== null) return <AnnualReport year={reportYear} years={reportYears} books={books}
    sessions={data.sessions} dates={dates} goals={goals} onYear={setReportYear} onClose={() => setReportYear(null)} />;

  const averageStartLabel = averageStart == null ? '—' : (() => {
    const totalMinutes = Math.round(averageStart * 60);
    return `${String(Math.floor(totalMinutes / 60) % 24).padStart(2, '0')}:${String(totalMinutes % 60).padStart(2, '0')}`;
  })();
  const peakHourLabel = summaryStats.all.seconds > 0 && peakHour >= 0 ? `${String(peakHour).padStart(2, '0')}:00` : '—';

  return <section className="page-content reading-stats">
    <div className="page-heading"><div><h1>阅读统计</h1><p className="rs-subtitle">阅读数据截至 {today}</p></div>
      <div className="rs-heading-actions">
        <button type="button" className="rs-icon-button" aria-label="配置统计模块" title="配置统计模块" onClick={() => setConfigOpen(true)}>
          <Icon name="settings" size={20} />
        </button>
        {mobile ? <ActionsMenu label="统计操作" title="统计操作" sections={[{ title: '管理', items: manageItems }, { title: '报告', items: reportItems }, { title: '导出', items: exportItems }]} /> : <div className="rs-export">
          <button onClick={openManager}>统计管理</button>
          <button onClick={() => setReportYear(currentYear)}>年度报告</button>
          <button disabled={!hasData} onClick={exportCsv}>导出 CSV</button>
          <button disabled={!hasData} onClick={exportJson}>导出 JSON</button>
        </div>}
      </div>
    </div>
    {failed && <p role="alert">无法更新统计，当前显示上次读取的记录。</p>}

    <div className="rs-scope-bar">
      <div className="rs-scope-tabs" role="group" aria-label="统计时间范围">
        {([['day', '日'], ['month', '月'], ['year', '年'], ['all', '总']] as const).map(([key, label]) =>
          <button key={key} type="button" aria-pressed={summaryScope === key} onClick={() => setSummaryScope(key)}>{label}</button>)}
      </div>
      {summaryScope !== 'all' && <div className="rs-period-nav" role="group" aria-label="切换统计周期">
        <button type="button" aria-label={periodPrevLabel} onClick={() => shiftPeriod(-1)}>‹</button>
        <span className="rs-scope-label" aria-live="polite">{summaryScopeLabel}</span>
        <button type="button" aria-label={periodNextLabel} disabled={periodNextDisabled} onClick={() => shiftPeriod(1)}>›</button>
      </div>}
    </div>

    <section className="rs-summary" aria-label="阅读总览" hidden={!visibleModules.summary}>
      <div className="rs-summary-head">
        <div><h2>阅读总览</h2><small>{summaryScopeLabel}</small></div>
      </div>
      <div className="rs-cards">
        <div className="rs-card rs-total">
          <span>{summaryScope === 'all' ? '累计阅读时长' : '阅读时长'}</span><strong title={`${summaryStats.all.seconds} 秒`}>{compactDuration(summaryStats.all.seconds)}</strong>
          <small>{summaryScope === 'day' ? summaryScopeLabel : `今日 ${formatDuration(todaySeconds)} · 本周 ${formatDuration(week)}`}</small>
        </div>
        {!dayScope && <div className="rs-card">
          <span>阅读天数</span><strong>{summaryStats.days.size} 天</strong>
          <small>连续阅读 {streak(summaryStats.days, today)} 天</small>
        </div>}
        <div className="rs-card">
          <span>{summaryScope === 'all' ? '累计阅读书籍' : '阅读书籍'}</span><strong>{summaryStats.read} 本</strong>
          <small>书架 {shelf.length} · 已读 {summaryFinished}</small>
        </div>
        <div className="rs-card">
          <span>笔记数量</span><strong>{summaryStats.all.notes} 条</strong>
          <small>划线 {summaryStats.marks} · 想法 {summaryStats.thoughts} · 书签 {summaryStats.bookmarks}</small>
        </div>
        <div className="rs-card">
          <span>阅读字数</span><strong>{compactCount(summaryStats.all.chars)}</strong>
          <small>按读完章节累计</small>
        </div>
        <div className="rs-card">
          <span>阅读速度</span><strong>{summaryStats.speed == null ? '—' : `${summaryStats.speed}字/分`}</strong>
          <small>已读字数÷阅读时长</small>
        </div>
        {!dayScope && <div className="rs-card">
          <span>今日阅读</span><strong>{compactDuration(todaySeconds)}</strong>
          <small>本周累计 {formatDuration(week)}</small>
        </div>}
        {!dayScope && <div className="rs-card">
          <span>日均阅读</span><strong>{compactDuration(summaryAverageDay)}</strong>
          <small>按阅读天数计算</small>
        </div>}
        {!dayScope && <div className="rs-card">
          <span>连续阅读</span><strong>{streak(summaryStats.days, today)} 天</strong>
          <small>最长连续 {summaryLongest} 天</small>
        </div>}
        {!dayScope && <div className="rs-card">
          <span>最长连续</span><strong>{summaryLongest} 天</strong>
          <small>{summaryScope === 'all' ? '全部阅读记录' : summaryScopeLabel}</small>
        </div>}
        <div className="rs-card">
          <span>读完书籍</span><strong>{summaryFinished} 本</strong>
          <small>书架已读状态</small>
        </div>
        <div className="rs-card">
          <span>书签数量</span><strong>{summaryStats.bookmarks} 个</strong>
          <small>当前保留的阅读书签</small>
        </div>
      </div>
    </section>

    <section className="rs-panel rs-goals-panel" aria-label="阅读目标" hidden={!visibleModules.goals}>
      <ReadingGoals goals={goals} sessions={data.sessions} books={books} onSetup={onOpenSettings} />
    </section>

    <section className="rs-panel rs-trend-panel" aria-label="阅读时间趋势" hidden={!visibleModules.trend || !showTrend}>
      <div className="rs-row"><div><h2>阅读时间趋势</h2><small>{selectedYear} 年每月阅读时长</small></div><span className="rs-pill">{selectedYear}</span></div>
      <HabitBars values={yearTrend.monthly} labels={['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月']} caption={`${selectedYear} 年每月阅读时长`} />
      <p className="rs-caption">年度累计 {formatDuration(yearTrend.seconds)} · 阅读 {yearTrend.days} 天 · 最长连续 {yearTrend.longest} 天</p>
    </section>

    <section className="rs-panel rs-preference-panel" aria-label="阅读偏好" hidden={!visibleModules.preferences}>
        <div className="rs-row"><h2>阅读偏好</h2><small>按阅读时长占比</small></div>
        {preferences.length ? <div className="rs-pref-list">
          {preferences.map(preference => <div key={preference.name} className="rs-pref-row">
            <div><strong title={preference.name}>{preference.name}</strong><span>{Math.round(preference.percent)}%</span></div>
            <span className="rs-pref-track" aria-hidden="true"><span style={{ width: `${Math.max(preference.percent, preference.percent > 0 ? 3 : 0)}%` }} /></span>
            <small>{formatDuration(preference.seconds)}</small>
          </div>)}
        </div> : <p className="rs-empty">开始阅读后，这里会显示你的分类和标签偏好。</p>}
        <p className="rs-caption">优先按书籍分类统计，未分类书籍使用标签。</p>
    </section>

    <section className="rs-panel rs-author-panel" aria-label="作者云" hidden={!visibleModules.authors}>
        <div className="rs-row"><h2>作者云</h2><small>按阅读时长加权</small></div>
        {authors.length ? <div className="rs-cloud">
          {authors.map((author, index) => <span key={author.name}
            style={{ fontSize: `${Math.min(34, 13 + author.share * 42)}px`, opacity: Math.max(.55, 1 - index * .045) }}
            title={`${author.name} · ${formatDuration(author.seconds)}`}>{author.name}</span>)}
        </div> : <p className="rs-empty">开始阅读后，这里会显示你读得最多的作者。</p>}
        <p className="rs-caption">字号越大，代表该作者的阅读时长越长。</p>
    </section>

    <section className="rs-panel rs-ranking-panel" aria-label="阅读时长排行" hidden={!visibleModules.ranking}>
      <div className="rs-row"><h2>阅读时长排行榜</h2>
      </div>
      <p className="rs-overview" aria-live="polite">{label} · {formatDuration(current.seconds)} · {summaryScope === 'all' ? '笔记' : '新增笔记'} {current.notes} 条</p>
      <Ranking key={label} period={current} books={books} onDetail={id => setDetailId(id === detailId ? '' : id)} />
    </section>

    {detail && <section className="rs-panel rs-detail" aria-label="单书统计" hidden={!visibleModules.ranking}>
      <div className="rs-row"><h2>{detailTitle}</h2><button className="rs-link" onClick={() => setDetailId('')}>收起</button></div>
      <div className="rs-detail-grid">
        <div><span>累计时长</span><strong>{formatDuration(detail.seconds)}</strong></div>
        <div><span>阅读字数</span><strong>{detailFixed ? '—' : `${formatCount(detail.chars)} 字`}</strong></div>
        <div><span>阅读速度</span><strong>{detailFixed || bookSpeed(detail) == null ? '—' : `${bookSpeed(detail)} 字/分钟`}</strong></div>
        <div><span>笔记</span><strong>{bookNotes.get(detailId) ?? 0} 条</strong></div>
        <div><span>全书字数</span><strong>{detailBook?.totalChars ? `${formatCount(detailBook.totalChars)} 字` : '—'}</strong></div>
        <div><span>当前进度</span><strong>{Math.round((progressMap.get(detailId) ?? 0) * 100)}%</strong></div>
        {detailBook?.rereading && <div><span>阅读轮次</span><strong>二刷中</strong></div>}
        {!!detailBook?.rereadCount && <div><span>二刷完成</span><strong>{detailBook.rereadCount} 次</strong></div>}
      </div>
      {detailFixed && <p className="rs-caption">固定版式只记录时长、进度和笔记，不支持按章节统计字数与速度。</p>}
    </section>}

    <section className="rs-panel rs-hours-panel" aria-label="阅读时段" hidden={!visibleModules.hours}>
      <div className="rs-row"><div><h2>阅读时段</h2><small>全天 24 小时阅读分布</small></div><span className="rs-pill">24H</span></div>
      <HabitBars values={scopedHours} labels={Array.from({ length: 24 }, (_, index) => index % 4 === 0 ? String(index) : '')} caption="按一天中的小时统计阅读时长" />
      <div className="rs-mini-metrics">
        <div><span>最常阅读</span><strong>{peakHourLabel}</strong></div>
        <div><span>平均时长</span><strong>{compactDuration(averageSession)}</strong></div>
        <div><span>平均开始</span><strong>{averageStartLabel}</strong></div>
        <div><span>夜间占比</span><strong>{Math.round(nightShare)}%</strong></div>
      </div>
    </section>

    <section className="rs-panel rs-dayparts-panel" aria-label="时段占比" hidden={!visibleModules.dayparts}>
      <div className="rs-row"><h2>时段占比</h2><small>阅读时长的全天分布</small></div>
      <div className="rs-stack-bar" role="img" aria-label="阅读时段占比">
        {dayparts.map((part, index) => <span key={part.label} className={`rs-stack-seg is-${index}`}
          style={{ width: `${part.seconds / daypartTotal * 100}%` }} title={`${part.label} ${Math.round(part.seconds / daypartTotal * 100)}%`} />)}
      </div>
      <div className="rs-legend">
        {dayparts.map((part, index) => <div key={part.label}>
          <span className={`rs-legend-dot is-${index}`} /><span>{part.label}</span>
          <strong>{Math.round(part.seconds / daypartTotal * 100)}%</strong>
          <small>{formatDuration(part.seconds)}</small>
        </div>)}
      </div>
    </section>

    <section className="rs-panel rs-heatmap-panel" aria-label="阅读热力图" hidden={!visibleModules.heatmap || !showHeatmap}>
      <div className="rs-row"><div><h2>阅读热力图</h2><small>{selectedYear} 年阅读足迹</small></div><span className="rs-pill">{selectedYear}</span></div>
      <YearHeatmap dates={summaryStats.dates} year={selectedYear} today={today} dailyGoalSeconds={dailyGoalSeconds} />
      <p className="rs-caption">每个小格代表一天。颜色越深，阅读时间越长。{dailyGoalSeconds > 0 ? '带描边的日期完成了每日目标。' : ''}</p>
    </section>

    <section className="rs-panel rs-books-panel" aria-label="读完的书" hidden={!visibleModules.finished}>
      <div className="rs-row"><div><h2>读完的书</h2><small>{scopedFinishedBooks.length} 本已读完</small></div></div>
      <BookGrid books={scopedFinishedBooks.slice(0, 12)} progress={progressMap} empty="还没有读完的书，继续读下去吧。" />
    </section>

    <section className="rs-panel rs-books-panel" aria-label="在读的书" hidden={!visibleModules.reading}>
      <div className="rs-row"><div><h2>在读的书</h2><small>{readingCount} 本在读</small></div></div>
      <BookGrid books={readingBooks} progress={progressMap} empty="还没有标记为在读的书籍。" />
    </section>

    <section className="rs-panel rs-status-panel" aria-label="书籍状态" hidden={!visibleModules.status || !showStatus}>
        <div className="rs-row"><div><h2>书籍状态</h2><small>书架共 {shelf.length} 本</small></div><span className="rs-pill">平均 {Math.round(averageProgress)}%</span></div>
        <div className="rs-stack-bar rs-status-bar" role="img" aria-label="书籍阅读状态占比">
          {statusRows.map((row, index) => <span key={row.key} className={`rs-status-seg is-${index}`}
            style={{ width: `${row.count / statusTotal * 100}%` }} title={`${row.label} ${row.count} 本`} />)}
        </div>
        <div className="rs-status-legend">
          {statusRows.map((row, index) => <div key={row.key}>
            <span className={`rs-legend-dot is-${index}`} /><span>{row.label}</span><strong>{row.count} 本</strong>
          </div>)}
        </div>
        <p className="rs-caption">平均阅读进度 {Math.round(averageProgress)}% · 共 {scopedFinishedBooks.length} 本已读完</p>
    </section>

    <section className="rs-panel rs-daily-panel" aria-label="单日时长分布" hidden={!visibleModules.daily || !showDaily}>
        <div className="rs-row"><div><h2>单日时长分布</h2><small>按 {summaryStats.days.size} 个阅读日</small></div></div>
        <ValueBars values={dailyBuckets.map(bucket => bucket.count)} labels={dailyBuckets.map(bucket => bucket.label)}
          caption="按单日阅读时长分布" formatValue={value => `${value}天`} />
        <p className="rs-caption">只统计当天累计阅读满 1 分钟的日子。</p>
    </section>

    <section className="rs-panel rs-weekday-panel" aria-label="星期分布" hidden={!visibleModules.weekday || !showWeekday}>
      <div className="rs-row"><h2>星期分布</h2><small>按星期统计阅读时长</small></div>
      <HabitBars values={scopedWeekday} labels={weekdays} caption="按星期的阅读时长" />
      <div className="rs-mini-metrics">
        <div><span>最常阅读</span><strong>{peakWeekday >= 0 ? `星期${weekdays[peakWeekday]}` : '—'}</strong><small>{peakWeekday >= 0 ? `${Math.round(weekShare)}% 占比` : '暂无数据'}</small></div>
        <div><span>工作日日均</span><strong>{compactDuration(workdayAverage)}</strong></div>
        <div><span>周末日均</span><strong>{compactDuration(weekendAverage)}</strong></div>
        <div><span>阅读天数</span><strong>{summaryStats.days.size} 天</strong></div>
      </div>
    </section>

    <section className="rs-panel rs-calendar-panel" aria-label="阅读日历" hidden={!visibleModules.calendar || !showCalendar}>
        <div className="rs-row"><h2>阅读日历</h2><button className="rs-link" onClick={() => showDay(today)}>回到今天</button></div>
        <div className="rs-row"><strong aria-live="polite">本月阅读 {formatDuration(summaryStats.dates.get(monthKey)?.seconds ?? 0)}</strong></div>
        <div className="rs-calendar" style={{ '--rs-calendar-lanes': calendarLaneBooks.length } as CSSProperties}>
          {weekdays.map(d => <span key={d}>{d}</span>)}
          {Array.from({ length }, (_, i) => {
            const key = `${monthKey}-${String(i + 1).padStart(2, '0')}`;
            const dayPeriod = summaryStats.dates.get(key);
            const seconds = dayPeriod?.seconds ?? 0;
            const prevPeriod = i > 0 ? summaryStats.dates.get(`${monthKey}-${String(i).padStart(2, '0')}`) : undefined;
            const nextPeriod = i + 1 < length ? summaryStats.dates.get(`${monthKey}-${String(i + 2).padStart(2, '0')}`) : undefined;
            const column = (offset + i) % 7;
            const bookSummary = dayBookRows(dayPeriod).map(book => `${book.title} ${formatDuration(book.seconds)}`).join('、');
            const metGoal = dailyGoalSeconds > 0 && seconds >= dailyGoalSeconds;
            const caption = `${key}，阅读 ${formatDuration(seconds)}，新增笔记 ${dayPeriod?.notes ?? 0} 条${bookSummary ? `，书籍：${bookSummary}` : ''}${metGoal ? '，已达成每日目标' : ''}`;
            return <button key={key} className={metGoal ? 'is-goal-met' : undefined} style={i === 0 ? { gridColumnStart: offset + 1 } : undefined}
              title={caption} aria-label={caption} aria-current={key === today ? 'date' : undefined}
              aria-pressed={selected === key} data-heat={heat(seconds)} disabled={key > today}
              onClick={() => showDay(key)}>
              <span className="rs-calendar-date">{i + 1}</span>
              <small>{seconds > 0 && (seconds < minute ? '<1' : Math.floor(seconds / minute))}</small>
              {calendarLaneBooks.length > 0 && <span className="rs-day-bars" aria-hidden="true">
                {calendarLaneBooks.map(lane => {
                  const item = dayPeriod?.books.get(lane.bookId);
                  if (!item || item.seconds <= 0) return <span key={lane.bookId} className="rs-day-lane" />;
                  const hasPrev = column > 0 && !!prevPeriod?.books.get(lane.bookId)?.seconds;
                  const hasNext = column < 6 && !!nextPeriod?.books.get(lane.bookId)?.seconds;
                  return <span key={lane.bookId} className="rs-day-lane">
                    <span className={`rs-day-lane-bar${hasPrev ? ' has-prev' : ''}${hasNext ? ' has-next' : ''}`}
                      style={{ backgroundColor: lane.color }}
                      title={`${lane.title}：${formatDuration(item.seconds)}`} />
                  </span>;
                })}
              </span>}
            </button>;
          })}
        </div>
        <p className="rs-caption">日期下方为阅读分钟数，横柱表示当天读过的书籍；同一本书的连续日期会连成一条横柱。选择日期查看书籍明细。</p>
        <div className="rs-selected-day" aria-live="polite">
          <div className="rs-selected-day-head"><h3>{selected} · 当天阅读</h3><small>{selectedDayBooks.length} 本书</small></div>
          {selectedDayBooks.length ? <div className="rs-selected-day-list">
            {selectedDayBooks.map(book => <div key={book.bookId} className="rs-selected-day-row">
              <span className="rs-selected-day-dot" style={{ backgroundColor: book.color }} />
              <strong title={book.title}>{book.title}</strong>
              <span className="rs-selected-day-track"><span style={{ width: `${Math.max(8, book.seconds / selectedDayMax * 100)}%`, backgroundColor: book.color }} /></span>
              <small>{formatDuration(book.seconds)}</small>
            </div>)}
          </div> : <p className="rs-caption">这一天还没有阅读记录。</p>}
        </div>

    </section>

    <section className="rs-panel rs-calendar-note" aria-label="阅读说明" hidden={!visibleModules.rhythm || !showRhythm}>
        <div className="rs-row"><h2>阅读节奏</h2></div>
        <div className="rs-note-list">
          <div><span>连续阅读</span><strong>{streak(summaryStats.days, today)} 天</strong><small>距离最长 {summaryLongest} 天</small></div>
          <div><span>最快速度</span><strong>{summaryStats.speed == null ? '—' : `${summaryStats.speed} 字/分`}</strong><small>已读字数÷阅读时长</small></div>
          <div><span>阅读字数</span><strong>{compactCount(summaryStats.all.chars)}</strong><small>按读完章节累计</small></div>
        </div>
        <p className="rs-caption">统计只包含正文阅读时间；切换工具、锁屏或后台时暂停计时。</p>
    </section>

    <details className="rs-help">
      <summary>统计说明</summary>
      <p>顶部的日、月、年、总控制下方所有统计模块；日、月、年可用前后按钮切换周期，总不切换。日只显示当天相关指标，月显示日历与月度分布，年显示趋势与热力图；不适用于当前时间范围的模块会自动隐藏。</p>
      <p>只记录正文可见时长。切到后台、打开目录或工具时暂停；默认连续 2 分钟无操作后暂停，翻页、滚动或触摸正文会恢复。时长是估算值，多台设备同时阅读会分别累计。</p>
      <p>时长按已保存的阅读记录累加，移出书架后保留历史时长。每天或每本书累计满 1 分钟，才计入阅读天数或累计阅读书籍。今天未满 1 分钟时，连续阅读从昨天算起。</p>
      <p>阅读字数按读完章节累计，二刷期间允许同一章节再次累计；普通打开已读完书籍不重复累计字数。阅读速度使用有字数的合理速度会话加权计算，不要求满 1 分钟；超过 3000 字/分钟的快速翻页会话不参与速度计算。固定版式不计字数与速度。星期和时段按会话开始时间归属。</p>
      <p>日历按阅读记录中的日期归类，日期下方显示当天阅读分钟数，每个日期格按书籍显示横向柱；同一本书在相邻日期会跨日期格连成一条横柱，换周后另起一行。排行百分比为该书在所选范围内的时长占比。</p>
      <p>热力图在年统计下显示所选年份每天的阅读时长；颜色越深代表当天阅读越久。日历只在月统计下出现。笔记只统计未删除的划线、高亮和独立想法，书签另计。</p>
    </details>

    {configOpen && <Sheet title="统计模块" onClose={() => setConfigOpen(false)}>
      <div className="rs-config">
        <p>选择要在统计页显示的模块，隐藏不会删除任何阅读数据。</p>
        <div className="rs-config-list">
          {STATS_MODULES.map(module => <label key={module.key} className="rs-config-row">
            <span><strong>{module.label}</strong><small>{module.hint}</small></span>
            <input type="checkbox" checked={visibleModules[module.key]} aria-label={`显示${module.label}`}
              onChange={event => setVisibleModules(previous => ({ ...previous, [module.key]: event.target.checked }))} />
          </label>)}
        </div>
        <button type="button" className="rs-config-reset" onClick={() => setVisibleModules({ ...DEFAULT_STATS_MODULES })}>恢复全部模块</button>
      </div>
    </Sheet>}

    {managerOpen && <Sheet title="统计管理" onClose={() => setManagerOpen(false)}>
      <div className="rs-manager">
        <p className="rs-manager-hint">选择书籍，可以删除它们的阅读记录，或把多本书的记录合并到其中一本。书籍本身会保留。</p>
        {managerMessage && <p className="rs-manager-message" role="status">{managerMessage}</p>}
        {!managementRows.length ? <p className="rs-empty">还没有可管理的阅读记录。</p> : <div className="rs-manager-list">
          {managementRows.map(row => {
            const title = row.book?.title || '未知书籍';
            const author = bookAuthor(row.book);
            return <label key={row.bookId} className="rs-manager-row">
              <input type="checkbox" checked={managerSelected.has(row.bookId)} aria-label={`选择《${title}》`}
                onChange={event => toggleManagerRow(row.bookId, event.target.checked)} />
              <span className="rs-manager-color" style={{ backgroundColor: bookColor(row.bookId) }} />
              <span className="rs-manager-main">
                <strong title={title}>{title}</strong>
                <small>{author} · {row.sessions} 次阅读</small>
              </span>
              <span className="rs-manager-stats">
                <strong>{compactDuration(row.seconds)}</strong>
                <small>{row.notes} 笔记 · {row.bookmarks} 书签</small>
              </span>
            </label>;
          })}
        </div>}
        {selectedManagementRows.length > 1 && <CustomSelect label="合并目标" value={effectiveManagerTarget}
          options={selectedManagementRows.map(row => ({ value: row.bookId, label: `${row.book?.title || '未知书籍'} · ${compactDuration(row.seconds)}` }))}
          onChange={setManagerTarget} />}
        <div className="rs-manager-actions">
          <button type="button" className="rs-manager-delete" disabled={!selectedManagementRows.length}
            onClick={() => void deleteSelectedManagement()}>删除所选记录</button>
          <button type="button" className="rs-manager-merge" disabled={selectedManagementRows.length < 2 || !effectiveManagerTarget}
            onClick={() => void mergeSelectedManagement()}>合并到所选书</button>
        </div>
        <p className="rs-caption">合并会把所选书籍的阅读时长、阅读进度、笔记和书签一起转移到目标书；原书删除统计后仍保留在书架。</p>
      </div>
    </Sheet>}
  </section>;
}
