/** Heuristic chapter detection for plain-text books. */

export interface TxtChapter {
  label: string;
  offset: number;
}

// Chinese headings such as 第一章 / 第12回 / 序章 / 楔子 / 尾声 / 番外,
// and English "Chapter 3" style headings. Whole-line matches only so ordinary
// narrative that merely mentions a chapter number is not treated as a heading.
const HEADING = /^\s*(?:第[0-9零一二三四五六七八九十百千万两〇]+[章节回卷部篇集]|序章|序言|楔子|引子|前言|后记|尾声|番外|Chapter\s+(?:\d+|[IVXLCDM]+))(?:[\s:：·、.].{0,40})?$/i;

export function parseTxtChapters(text: string): TxtChapter[] {
  const chapters: TxtChapter[] = [];
  let offset = 0;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (line.length > 2 && line.length <= 45 && HEADING.test(line) && !/[，。；！？]/.test(line)) {
      chapters.push({ label: line, offset });
    }
    offset += raw.length + 1;
  }
  return chapters;
}

/** Offset of the chapter containing the given character fraction. */
export function chapterAt(chapters: TxtChapter[], fraction: number, textLength: number): TxtChapter | undefined {
  if (!chapters.length || textLength <= 0) return undefined;
  const position = Math.max(0, Math.min(1, fraction)) * textLength;
  let found: TxtChapter | undefined;
  for (const chapter of chapters) {
    if (chapter.offset <= position) found = chapter;
    else break;
  }
  return found ?? chapters[0];
}
