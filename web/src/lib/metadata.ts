import { contributorStr, formatLanguageMap } from './util';

type AnyBook = {
  metadata?: Record<string, unknown>;
  getCover?: () => Promise<Blob | null | undefined>;
  destroy?: () => Promise<void> | void;
};

/** formats where foliate can read metadata and a cover page */
const META_FORMATS = ['epub', 'fb2', 'fbz', 'cbz', 'mobi', 'azw3'];

export interface ExtractedMeta {
  title?: string;
  author?: string;
  cover?: string;
}

async function loadFoliate(): Promise<{ makeBook: (file: Blob) => Promise<AnyBook> }> {
  return import(/* @vite-ignore */ new URL('/foliate/view.js', window.location.href).href) as Promise<{
    makeBook: (file: Blob) => Promise<AnyBook>;
  }>;
}

/** Downscale a cover image to a small JPEG data URL that is safe to store and sync. */
export async function shrinkCover(blob: Blob): Promise<string | undefined> {
  try {
    const bitmap = await createImageBitmap(blob);
    const maxW = 400;
    const scale = Math.min(1, maxW / Math.max(1, bitmap.width));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return undefined;
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    let quality = 0.82;
    let url = canvas.toDataURL('image/jpeg', quality);
    while (url.length > 140000 && quality > 0.44) {
      quality -= 0.12;
      url = canvas.toDataURL('image/jpeg', quality);
    }
    return url.length > 400000 ? undefined : url;
  } catch {
    return undefined;
  }
}

/**
 * Read title/author/cover from a book file. Best-effort: returns `{}` for
 * unsupported formats (txt/pdf) or when the file cannot be parsed.
 */
export async function extractBookMetadata(file: File): Promise<ExtractedMeta> {
  const ext = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
  if (!META_FORMATS.includes(ext)) return {};
  let book: AnyBook | undefined;
  try {
    const { makeBook } = await loadFoliate();
    book = await makeBook(file);
    const md = book.metadata ?? {};
    const title = formatLanguageMap(md.title as never).trim() || undefined;
    const authors = md.author as unknown;
    const authorText = authors ? contributorStr(authors as never).trim() : '';
    const author = authorText || undefined;
    let cover: string | undefined;
    try {
      if (typeof book.getCover === 'function') {
        const blob = await book.getCover();
        if (blob && blob.size) cover = await shrinkCover(blob);
      }
    } catch (err) {
      console.warn('封面读取失败', file.name, err);
    }
    return { title, author, cover };
  } catch (err) {
    console.warn('元数据读取失败', file.name, err);
    return {};
  } finally {
    try {
      await book?.destroy?.();
    } catch {
      /* ignore */
    }
  }
}
