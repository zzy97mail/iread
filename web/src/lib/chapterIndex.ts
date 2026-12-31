// SPDX-License-Identifier: AGPL-3.0-only
// Derived chapter word data. The book file remains the source of truth and this
// cache can always be rebuilt from it.
import type { BookChapterIndex, ChapterIndexEntry } from '../types';
import { parseTxtChapters } from './txt';
import { countChineseChars } from './util';

export const CHAPTER_INDEX_VERSION = 1;

export function countDocumentChars(doc: Document | undefined): number {
  return countChineseChars(doc?.body?.textContent ?? '');
}

export function makeTxtChapterIndex(bookId: string, sha256: string, contents: string): BookChapterIndex {
  const chapters = parseTxtChapters(contents);
  const totalChars = countChineseChars(contents);
  const entries: ChapterIndexEntry[] = chapters.length
    ? chapters.map((chapter, index) => {
      const end = chapters[index + 1]?.offset ?? contents.length;
      return {
        index,
        label: chapter.label,
        chars: countChineseChars(contents.slice(chapter.offset, end)),
        locator: { offset: chapter.offset },
        startFraction: contents.length ? chapter.offset / contents.length : 0,
      };
    })
    : [{ index: 0, label: '全书', chars: totalChars, locator: { offset: 0 }, startFraction: 0 }];
  return { bookId, sha256, version: CHAPTER_INDEX_VERSION, totalChars, chapters: entries, updatedAt: Date.now() };
}

export function makeSectionChapterIndex(bookId: string, sha256: string, chapters: ChapterIndexEntry[]): BookChapterIndex {
  const totalChars = chapters.reduce((sum, chapter) => sum + chapter.chars, 0);
  let cumulative = 0;
  const entries = chapters.map((chapter, index) => {
    const startFraction = totalChars > 0 ? cumulative / totalChars : (chapters.length ? index / chapters.length : 0);
    cumulative += chapter.chars;
    return { ...chapter, startFraction };
  });
  return { bookId, sha256, version: CHAPTER_INDEX_VERSION, totalChars, chapters: entries, updatedAt: Date.now() };
}

export function flattenToc<T extends { subitems?: T[] }>(items: T[]): T[] {
  const out: T[] = [];
  const visit = (list: T[]) => {
    for (const item of list) {
      out.push(item);
      if (item.subitems?.length) visit(item.subitems);
    }
  };
  visit(items);
  return out;
}

