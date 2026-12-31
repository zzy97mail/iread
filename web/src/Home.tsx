import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { db } from './lib/db';
import type { Book, ReadingGoalSettings, ReadingSession } from './types';
import { ReadingGoals } from './ReadingGoals';
import { formatCount } from './lib/util';
import { Icon } from './Icon';
import './home.css';

function homeDuration(seconds: number): string {
  const value = Math.max(0, Math.round(seconds));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  if (minutes > 0) return `${minutes} 分钟`;
  return value > 0 ? '不到 1 分钟' : '0 分钟';
}


export function Home({ books, goals, onOpen, onShelf, onSetup, onYearReport }: {
  books: Book[];
  goals: ReadingGoalSettings;
  onOpen: (book: Book, source?: HTMLElement) => void;
  onShelf: () => void;
  onSetup: () => void;
  onYearReport: () => void;
}) {
  const [progress, setProgress] = useState<Map<string, number>>(new Map());
  const [sessions, setSessions] = useState<ReadingSession[]>([]);
  useEffect(() => {
    const subscription = liveQuery(async () => ({
      progress: await db.progress.toArray(),
      sessions: await db.sessions.toArray(),
    })).subscribe({
      next: data => {
        setProgress(new Map(data.progress.filter(item => !item.deleted).map(item => [item.bookId, item.fraction])));
        setSessions(data.sessions);
      },
      error: () => undefined,
    });
    return () => subscription.unsubscribe();
  }, []);

  const readingBooks = books
    .filter(book => !book.deleted && (book.rereading || (book.status !== 'finished' &&
      (book.status === 'reading' || (progress.get(book.id) ?? 0) > 0))))
    .sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
  const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  const year = new Date().getFullYear();
  const finishedBooks = books
    .filter(book => {
      if (book.deleted || book.status !== 'finished') return false;
      const finishedAt = book.finishedAt ?? book.lastOpenedAt ?? book.updatedAt;
      return Number.isFinite(finishedAt) && new Date(finishedAt).getFullYear() === year;
    })
    .sort((a, b) => (b.finishedAt ?? b.lastOpenedAt ?? b.updatedAt) - (a.finishedAt ?? a.lastOpenedAt ?? a.updatedAt));
  const finishedRows: Book[][] = [];
  for (let index = 0; index < finishedBooks.length; index += 5) finishedRows.push(finishedBooks.slice(index, index + 5));
  const finishedIds = new Set(finishedBooks.map(book => book.id));
  const finishedSessions = sessions.filter(session => !session.deleted && finishedIds.has(session.bookId));
  const finishedSeconds = finishedSessions.reduce((sum, session) => sum + (session.activeSeconds || 0), 0);
  const finishedChars = finishedSessions.reduce((sum, session) => sum + (session.chars || 0), 0);

  return <section className="page-content home-page">
    <div className="page-heading home-heading">
      <div><h1>阅读</h1><p className="home-date">{dateLabel} · 继续读一点</p></div>
    </div>

    <section className="home-reading" aria-label="正在阅读">
      {readingBooks.length ? <div className="home-reading-scroll">
        {readingBooks.map(book => <button key={book.id} type="button" className="home-book-card" onClick={event => onOpen(book, event.currentTarget)}
          aria-label={`${book.rereading ? '继续二刷' : '继续阅读'}《${book.title}》`}>
          <span className="home-book-cover">
            {book.cover ? <img src={book.cover} alt="" /> : <span>{book.title.slice(0, 1)}</span>}
            {book.rereading && <span className="home-reread-badge">二刷</span>}
          </span>
        </button>)}
      </div> : <div className="home-reading-empty">
        <div><strong>还没有正在阅读的书</strong><small>去书架挑一本，首页会在这里接着上次的进度。</small></div>
        <button type="button" onClick={onShelf}>去书架</button>
      </div>}
    </section>

    <section className="home-goals" aria-label="阅读目标">
      <ReadingGoals goals={goals} sessions={sessions} books={books} onSetup={onSetup} />
    </section>

    <section className="home-finished" aria-label="今年读完的书">
      <div className="home-finished-head">
        <div className="home-finished-title">
          <h3>今年读完的书</h3>
          <button type="button" className="home-finished-count" onClick={onYearReport} aria-label="查看今年阅读报告">
            <strong>{finishedBooks.length}</strong>{goals.yearlyBooks > 0 && <small> / {goals.yearlyBooks}</small>}<span className="home-finished-chevron" aria-hidden="true">›</span>
          </button>
        </div>
        <button type="button" className="home-finished-expand" onClick={onYearReport} aria-label="打开年度阅读报告">
          <Icon name="expand" size={20} />
        </button>
      </div>
      {finishedBooks.length ? <div className="home-finished-shelves">
        {finishedRows.map((row, rowIndex) => <div className="home-finished-shelf" key={rowIndex}>
          <div className="home-finished-row">
            {row.map(book => <button key={book.id} type="button" className="home-finished-book" onClick={event => onOpen(book, event.currentTarget)} aria-label={`打开《${book.title}》`}>
              <span className="home-finished-cover">{book.cover ? <img src={book.cover} alt="" /> : <span>{book.title.slice(0, 1)}</span>}</span>
            </button>)}
          </div>
          <span className="home-shelf-board" aria-hidden="true" />
        </div>)}
      </div> : <div className="home-finished-empty">
        <span>今年还没有读完的书。</span>
        <button type="button" onClick={onShelf}>去书架</button>
      </div>}
      <div className="home-finished-stats">
        <span><Icon name="clock" size={16} />{homeDuration(finishedSeconds)}</span>
        <span><Icon name="notes" size={16} />{formatCount(finishedChars)} 字</span>
      </div>
    </section>
  </section>;
}
