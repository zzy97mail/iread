// SPDX-License-Identifier: AGPL-3.0-only
// The 3D cover layer above the real reader page. Geometry is shared with the
// reader layer; the page itself is the live Reader component, not a mock.
import type { Book, ReaderSettings } from './types';
import { computeBookOpenLayout, type BookOpenOrigin } from './bookOpenGeometry';
import './book-open.css';

export type { BookOpenOrigin };

export function BookOpenOverlay({ book, origin, mode = 'open', theme = 'paper', waiting = false }: {
  book: Book;
  origin?: BookOpenOrigin;
  mode?: 'open' | 'close';
  theme?: ReaderSettings['theme'];
  waiting?: boolean;
}) {
  const { coverStyle } = computeBookOpenLayout(origin);
  return <>
    <div className={`book-open-backdrop${waiting ? ' is-waiting' : ''}${mode === 'close' ? ' is-closing' : ''}`} aria-hidden="true" />
    <div className={`book-open-overlay book3d-overlay theme-${theme}${waiting ? ' is-waiting' : ''}${mode === 'close' ? ' is-closing' : ''}`} aria-hidden="true" style={coverStyle}>
      <div className="book3d-stage">
        <div className="book3d-book">
          <div className="book3d-cover">
            <div className="book3d-cover-front">
              {book.cover
                ? <img src={book.cover} alt="" draggable={false} />
                : <div className="book3d-fallback"><strong>{book.title}</strong>{book.author && <small>{book.author}</small>}</div>}
              <span className="book3d-spine-highlight" />
              <span className="book3d-cover-sheen" />
            </div>
            <div className="book3d-cover-back">
              <span className="book3d-spine-highlight book3d-spine-highlight-back" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </>;
}
