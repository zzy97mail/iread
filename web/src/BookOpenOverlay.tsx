// SPDX-License-Identifier: AGPL-3.0-only
// Cosmetic open-book transition. The reader is already loading underneath and
// all pointer events pass through, so this never gates reading.
import type { CSSProperties } from 'react';
import type { Book } from './types';
import './book-open.css';

export type BookOpenOrigin = { x: number; y: number; width: number; height: number };

export function BookOpenOverlay({ book, origin }: { book: Book; origin?: BookOpenOrigin }) {
  const viewportWidth = window.innerWidth || 390;
  const viewportHeight = window.innerHeight || 844;
  const openWidth = Math.min(230, viewportWidth * 0.55);
  const openHeight = openWidth * 1.5;
  const centerX = viewportWidth / 2;
  const centerY = viewportHeight / 2;
  const from = origin && origin.width > 0 && origin.height > 0
    ? {
      x: origin.x + origin.width / 2 - centerX,
      y: origin.y + origin.height / 2 - centerY,
      sx: origin.width / openWidth,
      sy: origin.height / openHeight,
    }
    : { x: 0, y: 24, sx: 0.84, sy: 0.84 };
  const fillScale = Math.max(viewportWidth / openWidth, viewportHeight / openHeight) * 1.02;
  const style = {
    '--open-w': `${openWidth}px`,
    '--open-h': `${openHeight}px`,
    '--from-x': `${from.x}px`,
    '--from-y': `${from.y}px`,
    '--from-sx': String(from.sx),
    '--from-sy': String(from.sy),
    '--fill-scale': String(fillScale),
  } as CSSProperties;
  return <div className="book-open-overlay" aria-hidden="true" style={style}>
    <div className="book-open-backdrop" />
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
  </div>;
}
