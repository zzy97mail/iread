import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import { db } from './lib/db';
import { dayKey, formatDuration } from './lib/util';
import type { Annotation, Book, ReadingSession } from './types';
import { ActionsMenu, useIsMobile } from './ActionsMenu';
import { Icon } from './Icon';
import './stats.css';

const minute = 60;
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const ranges = { all: '全部', month: '按月', day: '按日' };
type Range = keyof typeof ranges;

type BookPeriod = { seconds: number; chars: number; latest: number };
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
      const book = p.books.get(bookId) ?? { seconds: 0, chars: 0, latest: 0 };
      book.seconds += activeSeconds;
      book.chars += sessionChars;
      book.latest = Math.max(book.latest, endedAt || startedAt);
      p.books.set(bookId, book);
    }
    const started = new Date(startedAt);
    if (!Number.isNaN(started.getTime())) {
      weekdaySeconds[(started.getDay() + 6) % 7] += activeSeconds;
      hours[started.getHours()] += activeSeconds;
      if (activeSeconds >= minute && sessionChars > 0) {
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

const numberFormat = new Intl.NumberFormat('zh-CN');
function formatCount(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10000) return `${(value / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return numberFormat.format(Math.round(value));
}

function bookSpeed(book: BookPeriod | undefined) {
  if (!book || book.seconds < minute || book.chars <= 0) return null;
  return Math.round(book.chars / book.seconds * 60);
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Ranking({ period, books, onDetail }: {
  period: Period; books: Book[]; onDetail?: (bookId: string) => void;
}) {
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
          <button type="button" className="rs-title" title={title} onClick={() => onDetail?.(id)}>{title}</button>
          <span title={`${book.seconds} 秒`}>{formatDuration(book.seconds)}</span>
          <span className="rs-track" aria-hidden="true"><span style={{ width: `${share}%` }} /></span>
          <small>{share < 1 ? '<1' : Math.round(share)}%</small>
        </li>;
      })}
    </ol>
    {ranked.length > 10 && <button className="rs-link" onClick={() => setExpanded(!expanded)}>{expanded ? '只看前 10 本' : `查看全部 ${ranked.length} 本`}</button>}
  </>;
}

function HabitBars({ values, labels, caption }: { values: number[]; labels: string[]; caption: string }) {
  const max = Math.max(...values, 1);
  return <div className="rs-bars" role="img" aria-label={caption}>
    {values.map((value, index) => <div key={index} className="rs-bar-col">
      <span className="rs-bar" style={{ height: `${value > 0 ? Math.max(6, value / max * 100) : 0}%` }} title={`${labels[index]} ${formatDuration(value)}`} />
      <small>{labels[index]}</small>
    </div>)}
  </div>;
}

export function Stats({ books }: { books: Book[] }) {
  const [data, setData] = useState<ReturnType<typeof summarize> | null>(null);
  const [failed, setFailed] = useState(false);
  const [today, setToday] = useState(() => dayKey());
  const [selected, setSelected] = useState(today);
  const [range, setRange] = useState<Range>('all');
  const [detailId, setDetailId] = useState('');
  const mobile = useIsMobile();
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

  const { all, dates, days, read, marks, thoughts, bookmarks, speed, hours, weekdaySeconds, bookNotes } = data;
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
  const hourBuckets = Array.from({ length: 6 }, (_, index) => hours.slice(index * 4, index * 4 + 4).reduce((sum, value) => sum + value, 0));
  const detail = detailId ? all.books.get(detailId) : undefined;
  const detailTitle = books.find(book => book.id === detailId)?.title || '书架外的书籍';
  const dayRows = [...dates].filter(([key]) => key.length === 10).sort(([a], [b]) => a.localeCompare(b));
  function moveMonth(delta: number) {
    const key = dayKey(new Date(year, month - 1 + delta, 1).getTime());
    setSelected(key.slice(0, 7) === today.slice(0, 7) ? today : key);
    setRange('month');
  }
  function showDay(key: string) {
    setSelected(key);
    setRange('day');
  }
  function exportCsv() {
    const lines = ['date,activeSeconds,minutes,notes,chars'];
    for (const [key, p] of dayRows) lines.push([key, p.seconds, (p.seconds / minute).toFixed(2), p.notes, p.chars].join(','));
    download('iread-stats.csv', lines.join('\n'), 'text/csv;charset=utf-8');
  }
  function exportJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      totals: { activeSeconds: all.seconds, readingDays: days.size, booksRead: read, notes: all.notes, chars: all.chars, speed },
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

  return <section className="page-content reading-stats">
    <div className="page-heading"><h1>阅读统计</h1>
      {mobile ? <ActionsMenu label="统计操作" title="统计操作" sections={[{ title: '导出', items: exportItems }]} /> : <div className="rs-export">
        <button disabled={!hasData} onClick={exportCsv}>导出 CSV</button>
        <button disabled={!hasData} onClick={exportJson}>导出 JSON</button>
      </div>}
    </div>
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
      <div className="rs-card">
        <span>阅读字数</span><strong>{formatCount(all.chars)} 字</strong>
        <small>按阅读进度估算，含重读</small>
      </div>
      <div className="rs-card">
        <span>阅读速度</span><strong>{speed == null ? '—' : `${speed} 字/分钟`}</strong>
        <small>只统计满 1 分钟的会话</small>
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
        <Ranking key={label} period={current} books={shelf} onDetail={id => setDetailId(id === detailId ? '' : id)} />
      </section>
    </div>

    {detail && <section className="rs-panel rs-detail" aria-label="单书统计">
      <div className="rs-row"><h2>{detailTitle}</h2><button className="rs-link" onClick={() => setDetailId('')}>收起</button></div>
      <div className="rs-detail-grid">
        <div><span>累计时长</span><strong>{formatDuration(detail.seconds)}</strong></div>
        <div><span>阅读字数</span><strong>{formatCount(detail.chars)} 字</strong></div>
        <div><span>阅读速度</span><strong>{bookSpeed(detail) == null ? '—' : `${bookSpeed(detail)} 字/分钟`}</strong></div>
        <div><span>笔记</span><strong>{bookNotes.get(detailId) ?? 0} 条</strong></div>
      </div>
    </section>}

    <section className="rs-panel rs-habits" aria-label="阅读习惯">
      <div className="rs-row"><h2>阅读习惯</h2><small className="rs-caption">全部记录</small></div>
      <div className="rs-habit-grid">
        <div>
          <h3>星期</h3>
          <HabitBars values={weekdaySeconds} labels={weekdays} caption="按星期的阅读时长" />
        </div>
        <div>
          <h3>时段</h3>
          <HabitBars values={hourBuckets} labels={['0-4', '4-8', '8-12', '12-16', '16-20', '20-24']} caption="按时段的阅读时长" />
        </div>
      </div>
    </section>

    <details className="rs-help">
      <summary>统计说明</summary>
      <p>只记录正文可见时长。切到后台、打开目录或工具时暂停；默认连续 2 分钟无操作后暂停，翻页、滚动或触摸正文会恢复。时长是估算值，多台设备同时阅读会分别累计。</p>
      <p>时长按已保存的阅读记录累加，移出书架后保留历史时长。每天或每本书累计满 1 分钟，才计入阅读天数或累计阅读书籍。今天未满 1 分钟时，连续阅读从昨天算起。</p>
      <p>阅读字数按阅读进度和书籍字数估算，含重读；阅读速度只统计满 1 分钟且字数大于 0 的会话，使用总字数除以总时长加权计算。星期和时段按会话开始时间归属。</p>
      <p>日历按阅读记录中的日期归类，底色从浅到深表示不足 1 分钟、1 至 15 分钟、15 至 30 分钟、30 至 60 分钟、1 至 2 小时、超过 2 小时。排行百分比为该书在所选范围内的时长占比。</p>
      <p>笔记只统计未删除的划线、高亮和独立想法。带想法的划线仍算一条笔记，书签另计。新增笔记按本地创建日期统计。</p>
    </details>
  </section>;
}
