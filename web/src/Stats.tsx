import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import { db } from './lib/db';
import { dayKey, formatDuration } from './lib/util';
import type { Annotation, Book, ReadingSession } from './types';
import './stats.css';

const minute = 60;
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const ranges = { all: '全部', month: '按月', day: '按日' };
type Range = keyof typeof ranges;

function period() {
  return { seconds: 0, notes: 0, books: new Map<string, { seconds: number; latest: number }>() };
}

type Period = ReturnType<typeof period>;

function summarize(sessions: ReadingSession[], annotations: Annotation[], bookmarks: number) {
  const all = period();
  const dates = new Map<string, Period>();
  function get(key: string) {
    if (!dates.has(key)) dates.set(key, period());
    return dates.get(key)!;
  }

  // Keep historical sessions when a book leaves the shelf. The session's dayKey
  // belongs to the recording device and must not be reinterpreted in UTC.
  const now = Date.now();
  for (const { deleted, bookId, dayKey: key, activeSeconds, startedAt, endedAt } of sessions) {
    if (deleted || !Number.isFinite(activeSeconds) || activeSeconds <= 0 || activeSeconds > 86400 ||
      !Number.isFinite(startedAt) || startedAt > now || !/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
    for (const p of [all, get(key.slice(0, 7)), get(key)]) {
      p.seconds += activeSeconds;
      const book = p.books.get(bookId) ?? { seconds: 0, latest: 0 };
      book.seconds += activeSeconds;
      book.latest = Math.max(book.latest, endedAt || startedAt);
      p.books.set(bookId, book);
    }
  }
  let marks = 0, thoughts = 0;
  for (const note of annotations) {
    if (note.deleted) continue;
    all.notes++;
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
  return { all, dates, days, read, marks, thoughts, bookmarks };
}

async function loadStats(database: typeof db) {
  const [sessions, notes, bookmarks] = await Promise.all([
    database.sessions.toArray(), database.annotations.toArray(),
    database.bookmarks.filter(b => !b.deleted).count(),
  ]);
  return summarize(sessions, notes, bookmarks);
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

function heat(seconds: number) {
  const minutes = seconds / minute;
  return minutes < 1 ? 0 : minutes < 15 ? 1 : minutes < 30 ? 2 : minutes < 60 ? 3 : minutes <= 120 ? 4 : 5;
}

function Ranking({ period, books }: { period: Period; books: Book[] }) {
  const [expanded, setExpanded] = useState(false);
  const titles = new Map(books.map(b => [b.id, b.title]));
  const ranked = [...period.books].sort(([, a], [, b]) => b.seconds - a.seconds || b.latest - a.latest);
  if (!ranked.length) return <p className="rs-empty">这段时间还没有阅读记录</p>;
  return <>
    <ol className="rs-list">
      {ranked.slice(0, expanded ? ranked.length : 10).map(([id, book], index) => {
        const share = book.seconds / period.seconds * 100;
        const title = titles.get(id) || '书架外的书籍';
        return <li key={id}>
          <span className="rs-index">{index + 1}</span>
          <span className="rs-title" title={title}>{title}</span>
          <span title={`${book.seconds} 秒`}>{formatDuration(book.seconds)}</span>
          <span className="rs-track" aria-hidden="true"><span style={{ width: `${share}%` }} /></span>
          <small>{share < 1 ? '<1' : Math.round(share)}%</small>
        </li>;
      })}
    </ol>
    {ranked.length > 10 && <button className="rs-link" onClick={() => setExpanded(!expanded)}>{expanded ? '只看前 10 本' : `查看全部 ${ranked.length} 本`}</button>}
  </>;
}

export function Stats({ books }: { books: Book[] }) {
  const [data, setData] = useState<ReturnType<typeof summarize> | null>(null);
  const [failed, setFailed] = useState(false);
  const [today, setToday] = useState(() => dayKey());
  const [selected, setSelected] = useState(today);
  const [range, setRange] = useState<Range>('all');
  const database = db;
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

  const { all, dates, days, read, marks, thoughts, bookmarks } = data;
  const shelf = books.filter(book => !book.deleted);
  const monday = shiftDate(today, -(new Date().getDay() + 6) % 7);
  const week = weekdays.reduce((sum, _, i) => sum + (dates.get(shiftDate(monday, i))?.seconds ?? 0), 0);
  const monthKey = selected.slice(0, 7);
  const [year, month, day] = selected.split('-').map(Number);
  const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const length = new Date(year, month, 0).getDate();
  const monthLabel = `${year} 年 ${month} 月`;
  const label = range === 'day' ? `${monthLabel} ${day} 日` : range === 'month' ? monthLabel : '全部记录';
  const current = range === 'all' ? all : dates.get(range === 'month' ? monthKey : selected) ?? period();
  function moveMonth(delta: number) {
    const key = dayKey(new Date(year, month - 1 + delta, 1).getTime());
    setSelected(key.slice(0, 7) === today.slice(0, 7) ? today : key);
    setRange('month');
  }
  function showDay(key: string) {
    setSelected(key);
    setRange('day');
  }

  return <section className="page-content reading-stats">
    <div className="page-heading"><h1>阅读统计</h1></div>
    {failed && <p role="alert">无法更新统计，当前显示上次读取的记录。</p>}
    <div className="rs-cards">
      <div className="rs-card rs-total">
        <span>累计阅读时长</span><strong title={`${all.seconds} 秒`}>{formatDuration(all.seconds)}</strong>
        <small>今日 {formatDuration(dates.get(today)?.seconds ?? 0)} · 本周 {formatDuration(week)}</small>
      </div>
      <div className="rs-card">
        <span>阅读天数</span><strong>{days.size} 天</strong>
        <small>连续阅读 {streak(days, today)} 天</small>
      </div>
      <div className="rs-card">
        <span>累计阅读书籍</span><strong>{read} 本</strong>
        <small>书架藏书 {shelf.length} · 在读 {shelf.filter(b => b.status === 'reading').length} · 读完 {shelf.filter(b => b.status === 'finished').length}</small>
      </div>
      <div className="rs-card">
        <span>笔记数量</span><strong>{all.notes} 条</strong>
        <small>划线与高亮 {marks} · 想法 {thoughts} · 书签 {bookmarks}</small>
      </div>
    </div>

    <div className="rs-panels">
      <section className="rs-panel" aria-label="阅读日历">
        <div className="rs-row"><h2>阅读日历</h2><button className="rs-link" onClick={() => showDay(today)}>回到今天</button></div>
        <div className="rs-row rs-nav">
          <button aria-label="上个月" onClick={() => moveMonth(-1)}>‹</button>
          <strong aria-live="polite">{monthLabel} · {formatDuration(dates.get(monthKey)?.seconds ?? 0)}</strong>
          <button aria-label="下个月" disabled={monthKey >= today.slice(0, 7)} onClick={() => moveMonth(1)}>›</button>
        </div>
        <div className="rs-calendar">
          {weekdays.map(d => <span key={d}>{d}</span>)}
          {Array.from({ length }, (_, i) => {
            const key = `${monthKey}-${String(i + 1).padStart(2, '0')}`;
            const seconds = dates.get(key)?.seconds ?? 0;
            const caption = `${key}，阅读 ${formatDuration(seconds)}，新增笔记 ${dates.get(key)?.notes ?? 0} 条`;
            return <button key={key} style={i === 0 ? { gridColumnStart: offset + 1 } : undefined}
              title={caption} aria-label={caption} aria-current={key === today ? 'date' : undefined}
              aria-pressed={range === 'day' && selected === key} data-heat={heat(seconds)} disabled={key > today}
              onClick={() => showDay(key)}>
              {i + 1}<small>{seconds > 0 && (seconds < minute ? '<1' : Math.floor(seconds / minute))}</small>
            </button>;
          })}
        </div>
        <p className="rs-caption">日期下方为阅读分钟数，选择日期查看当日明细。</p>
      </section>

      <section className="rs-panel" aria-label="阅读时长排行">
        <div className="rs-row"><h2>阅读时长排行</h2>
          <div className="rs-ranges" role="group" aria-label="排行范围">
            {(Object.keys(ranges) as Range[]).map(key => <button key={key} aria-pressed={range === key} onClick={() => setRange(key)}>{ranges[key]}</button>)}
          </div>
        </div>
        <p className="rs-overview" aria-live="polite">{label} · {formatDuration(current.seconds)} · {range === 'all' ? '笔记' : '新增笔记'} {current.notes} 条</p>
        <Ranking key={label} period={current} books={shelf} />
      </section>
    </div>
    <details className="rs-help">
      <summary>统计说明</summary>
      <p>只记录正文可见时长。切到后台、打开目录或工具时暂停；默认连续 2 分钟无操作后暂停，翻页、滚动或触摸正文会恢复。时长是估算值，多台设备同时阅读会分别累计。</p>
      <p>时长按已保存的阅读记录累加，移出书架后保留历史时长。每天或每本书累计满 1 分钟，才计入阅读天数或累计阅读书籍。今天未满 1 分钟时，连续阅读从昨天算起。</p>
      <p>日历按阅读记录中的日期归类，底色从浅到深表示不足 1 分钟、1 至 15 分钟、15 至 30 分钟、30 至 60 分钟、1 至 2 小时、超过 2 小时。排行百分比为该书在所选范围内的时长占比。</p>
      <p>笔记只统计未删除的划线、高亮和独立想法。带想法的划线仍算一条笔记，书签另计。新增笔记按本地创建日期统计。</p>
    </details>
  </section>;
}
