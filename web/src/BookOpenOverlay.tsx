// SPDX-License-Identifier: AGPL-3.0-only
// A short, purely cosmetic cover-opening transition. It does not gate reading:
// the reader is already loading underneath and all pointer events pass through.
import type { Book } from './types';
import './book-open.css';

export function BookOpenOverlay({ book }: { book: Book }) {
  return <div className="book-open-overlay" aria-hidden="true">
    <div className="book-open-glow" />
    <div className="book-open-stage">
      <div className="book-open-book">
        <div className="book-open-page-stack" />
        <div className="book-open-page">
          <div className="book-open-page-title">{book.title}</div>
          <div className="book-open-page-lines" />
        </div>
        <div className="book-open-leaf">
          <div className="book-open-cover-front">
            {book.cover
              ? <img src={book.cover} alt="" draggable={false} />
              : <div className="book-open-fallback"><strong>{book.title}</strong>{book.author && <small>{book.author}</small>}</div>}
            <span className="book-open-spine" />
            <span className="book-open-cover-sheen" />
          </div>
          <div className="book-open-cover-back">
            <div className="book-open-back-lines" />
          </div>
        </div>
      </div>
    </div>
    <div className="book-open-caption">{book.title}</div>
  </div>;
}
