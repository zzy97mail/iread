// SPDX-License-Identifier: AGPL-3.0-only
// A short 3D cover-opening transition. The reader mounts underneath while the
// shelf remains visible behind the blurred backdrop. Motion uses only transform
// and opacity; all texture, thickness and shading are static CSS paint.
import type { CSSProperties } from 'react';
import type { Book, ReaderSettings } from './types';
import './book-open.css';

export type BookOpenOrigin = { x: number; y: number; width: number; height: number };

export function BookOpenOverlay({ book, origin, mode = 'open', theme = 'paper' }: {
  book: Book;
  origin?: BookOpenOrigin;
  mode?: 'open' | 'close';
  theme?: ReaderSettings['theme'];
}) {
  const viewportWidth = window.innerWidth || 390;
  const viewportHeight = window.innerHeight || 844;
  const landscape = viewportWidth > viewportHeight;
  const pages = landscape ? 2 : 1;
  const pageWidth = Math.min(230, viewportWidth * (landscape ? 0.3 : 0.44));
  const pageHeight = pageWidth * 1.5;
  const stageWidth = pageWidth * pages;
  const centerX = viewportWidth / 2;
  const centerY = viewportHeight / 2;
  const sourceX = origin ? origin.x + origin.width / 2 : centerX;
  const sourceY = origin ? origin.y + origin.height / 2 : centerY;
  const sourceWidth = origin?.width || pageWidth * 0.84;
  const sourceHeight = origin?.height || pageHeight * 0.84;
  const coverLeft = stageWidth - pageWidth;
  const coverCenterX = centerX - stageWidth / 2 + coverLeft + pageWidth / 2;
  const fillScale = Math.max(viewportWidth / stageWidth, viewportHeight / pageHeight) * 1.04;
  const style = {
    '--page-w': `${pageWidth}px`,
    '--open-h': `${pageHeight}px`,
    '--stage-w': `${stageWidth}px`,
    '--cover-left': `${coverLeft}px`,
    '--from-x': `${sourceX - coverCenterX}px`,
    '--from-y': `${sourceY - centerY}px`,
    '--from-sx': String(sourceWidth / pageWidth),
    '--from-sy': String(sourceHeight / pageHeight),
    '--fill-scale': String(fillScale),
  } as CSSProperties;
  return <div className={`book-open-overlay book3d-overlay theme-${theme}${mode === 'close' ? ' is-closing' : ''}${landscape ? ' is-landscape' : ' is-portrait'}`} aria-hidden="true" style={style}>
    <div className="book3d-backdrop" />
    <div className="book3d-stage">
      <div className="book3d-book">
        <div className="book3d-shadow" />
        <div className="book3d-pages" aria-hidden="true">
          <span className="book3d-page-edge" />
          <span className="book3d-page-edge" />
          <span className="book3d-page-edge" />
        </div>
        <div className="book3d-page">
          <div className="book3d-page-title">{book.title}</div>
          <div className="book3d-page-lines" />
          <span className="book3d-page-gutter" />
        </div>
        <div className="book3d-cover">
          <div className="book3d-cover-front">
            {book.cover
              ? <img src={book.cover} alt="" draggable={false} />
              : <div className="book3d-fallback"><strong>{book.title}</strong>{book.author && <small>{book.author}</small>}</div>}
            <span className="book3d-spine-highlight" />
            <span className="book3d-cover-sheen" />
          </div>
          <div className="book3d-cover-back">
            <div className="book3d-back-title">{book.title}</div>
            <div className="book3d-page-lines" />
            <span className="book3d-back-gutter" />
          </div>
        </div>
      </div>
    </div>
  </div>;
}
