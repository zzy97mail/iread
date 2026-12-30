import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { db } from './lib/db';
import type { Book, ReadingGoalSettings, ReadingSession } from './types';
import { ReadingGoals } from './ReadingGoals';
import './home.css';


export function Home({ books, goals, onOpen, onShelf, onSetup }: {
  books: Book[];
  goals: ReadingGoalSettings;
  onOpen: (book: Book) => void;
  onShelf: () => void;
  onSetup: () => void;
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
    .filter(book => !book.deleted && book.status !== 'finished' &&
      (book.status === 'reading' || (progress.get(book.id) ?? 0) > 0))
    .sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
  const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });

  return <section className="page-content home-page">
    <div className="page-heading home-heading">
      <div><h1>阅读</h1><p className="home-date">{dateLabel} · 继续读一点</p></div>
    </div>

    <section className="home-reading" aria-label="正在阅读">
      {readingBooks.length ? <div className="home-reading-scroll">
        {readingBooks.map(book => <button key={book.id} type="button" className="home-book-card" onClick={() => onOpen(book)}
          aria-label={`继续阅读《${book.title}》`}>
          <span className="home-book-cover">
            {book.cover ? <img src={book.cover} alt="" /> : <span>{book.title.slice(0, 1)}</span>}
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
  </section>;
}
