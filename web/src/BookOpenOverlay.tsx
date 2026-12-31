// SPDX-License-Identifier: AGPL-3.0-only
// Flat FLIP-style opening transition inspired by mature reading apps: the
// clicked cover and an inner paper page start as one object at the cover's
// screen rect, separate while scaling up, then the page expands to the viewport.
import type { CSSProperties } from 'react';
import type { Book } from './types';
import './book-open.css';

export type BookOpenOrigin = { x: number; y: number; width: number; height: number };

export function BookOpenOverlay({ book, origin }: { book: Book; origin?: BookOpenOrigin }) {
  const viewportWidth = window.innerWidth || 390;
  const viewportHeight = window.innerHeight || 844;
  const openWidth = Math.min(230, viewportWidth * 0.44);
  const openHeight = openWidth * 1.5;
  const centerX = viewportWidth / 2;
  const centerY = viewportHeight / 2;
  const sourceX = origin ? origin.x + origin.width / 2 : centerX;
  const sourceY = origin ? origin.y + origin.height / 2 : centerY;
  const sourceWidth = origin?.width || openWidth * 0.84;
  const sourceHeight = origin?.height || openHeight * 0.84;
  const coverCenterX = centerX - openWidth / 2;
  const pageCenterX = centerX + openWidth / 2;
  const fillScale = Math.max(viewportWidth / openWidth, viewportHeight / openHeight) * 1.04;
  const style = {
    '--open-w': `${openWidth}px`,
    '--open-h': `${openHeight}px`,
    '--from-cover-x': `${sourceX - coverCenterX}px`,
    '--from-page-x': `${sourceX - pageCenterX}px`,
    '--from-y': `${sourceY - centerY}px`,
    '--from-sx': String(sourceWidth / openWidth),
    '--from-sy': String(sourceHeight / openHeight),
    '--fill-scale': String(fillScale),
  } as CSSProperties;
  return <div className="book-open-overlay" aria-hidden="true" style={style}>
    <div className="book-open-backdrop" />
    <div className="book-open-page">
      <div className="book-open-page-title">{book.title}</div>
      <div className="book-open-page-lines" />
    </div>
    <div className="book-open-cover">
      {book.cover
        ? <img src={book.cover} alt="" draggable={false} />
        : <div className="book-open-fallback"><strong>{book.title}</strong>{book.author && <small>{book.author}</small>}</div>}
    </div>
  </div>;
}
