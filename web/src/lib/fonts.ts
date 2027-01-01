import { addFont, deleteFont, listFonts, updateFont } from './db';
import type { FontEntry } from '../types';
import { sha256Hex } from './util';
import { downloadBlob } from './api';
import { perfMark, perfMeasure } from './perf';

const FONT_VALUE = 'font';
const ACCEPTED = ['ttf', 'otf', 'woff', 'woff2'];
const MAX_FONT_BYTES = 30 * 1024 * 1024;

/** families successfully registered with the document */
const installed = new Set<string>();
const installedFaces = new Map<string, FontFace>();

export function isCustomFontFamily(family: string): boolean {
  return family.startsWith('iRead-');
}

export function isFontReady(family: string): boolean {
  return installed.has(family);
}

/** CSS value to put in style.fontFamily for a stored family id. */
export function fontStack(family: string): string {
  return isCustomFontFamily(family) ? `"${family}", serif` : family;
}

function familyFor(id: string): string {
  return `iRead-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

/**
 * Some generated fonts carry vhea version 0x00010001 (1.0.1) instead of the
 * OpenType 1.0 value 0x00010000. FontTools accepts it, but Chromium/OTS
 * rejects the whole face as invalid font data. Repair only that known table
 * field in place; the stored font bytes and SHA stay untouched.
 */
function repairFontData(buffer: ArrayBuffer): ArrayBuffer {
  if (buffer.byteLength < 12) return buffer;
  const view = new DataView(buffer);
  const sfnt = view.getUint32(0, false);
  if (sfnt !== 0x00010000 && sfnt !== 0x4f54544f && sfnt !== 0x74727565) return buffer;
  const tables = view.getUint16(4, false);
  for (let i = 0; i < tables; i++) {
    const record = 12 + i * 16;
    if (record + 16 > buffer.byteLength) break;
    if (view.getUint32(record, false) !== 0x76686561) continue; // 'vhea'
    const offset = view.getUint32(record + 8, false);
    if (offset + 4 <= buffer.byteLength && view.getUint32(offset, false) === 0x00010001) {
      view.setUint32(offset, 0x00010000, false);
    }
    break;
  }
  return buffer;
}

async function install(font: FontEntry): Promise<boolean> {
  if (installed.has(font.family) || !font.data) return false;
  const startMark = `font-install-start:${font.family}`;
  const endMark = `font-install-end:${font.family}`;
  perfMark(startMark);
  try {
    const buf = repairFontData(await font.data.arrayBuffer());
    const face = new FontFace(font.family, buf);
    await face.load();
    document.fonts.add(face);
    installed.add(font.family);
    installedFaces.set(font.family, face);
    perfMark(endMark);
    perfMeasure(`font-install:${font.family}`, startMark, endMark);
    return true;
  } catch (err) {
    perfMark(endMark);
    perfMeasure(`font-install:${font.family}`, startMark, endMark);
    console.warn('字体加载失败', font.name, err);
    return false;
  }
}

/** List font metadata without installing any faces. */
export async function loadFontMetadata(): Promise<FontEntry[]> {
  return listFonts();
}

/** Register every locally stored font. Kept for callers that explicitly need all faces. */
export async function ensureFontsLoaded(): Promise<FontEntry[]> {
  const fonts = await listFonts();
  await Promise.all(fonts.map(f => install(f)));
  return fonts;
}

/** Fetch the font binary from the server if this device only knows its metadata. */
async function ensureFontData(font: FontEntry): Promise<FontEntry> {
  if (font.data || !font.blobId) return font;
  try {
    const blob = await downloadBlob(font.blobId);
    await updateFont(font.id, { data: blob, dirty: false });
    return { ...font, data: blob };
  } catch {
    return font;
  }
}

export async function importFontFile(file: File): Promise<FontEntry> {
  const ext = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
  if (!ACCEPTED.includes(ext)) throw new Error('仅支持 ttf / otf / woff / woff2 字体文件');
  if (!file.size) throw new Error('字体文件为空');
  if (file.size > MAX_FONT_BYTES) throw new Error('字体文件超过 30MB');
  const data = file.slice(0, file.size, file.type || 'font/ttf');
  const sha256 = await sha256Hex(await data.arrayBuffer());
  const existing = (await listFonts()).find(f => f.sha256 === sha256);
  if (existing) return existing;
  const name = file.name.replace(/\.[^.]+$/, '');
  const family = familyFor(sha256.slice(0, 12));
  const row = await addFont({ name, family, fileName: file.name, size: file.size, data, sha256 });
  await install(row);
  return row;
}

export async function removeFont(id: string) {
  const row = (await listFonts()).find(font => font.id === id);
  await deleteFont(id);
  if (row) {
    const face = installedFaces.get(row.family);
    if (face) document.fonts.delete(face);
    installedFaces.delete(row.family);
    installed.delete(row.family);
  }
}

/** Ensure a font is available for rendering (downloads on demand). */
export async function ensureFontReady(family: string): Promise<void> {
  if (!isCustomFontFamily(family) || installed.has(family)) return;
  const fonts = await listFonts();
  const font = fonts.find(f => f.family === family);
  if (!font) return;
  const withData = await ensureFontData(font);
  await install(withData);
}

export const FONT_ACCEPT = '.ttf,.otf,.woff,.woff2';
export const FONT_KIND = FONT_VALUE;

const faceUrls = new Map<string, string>();

/**
 * CSS text that registers a stored custom font inside an EPUB iframe document.
 * iframe documents have their own font set, so FontFace entries added to the
 * parent document are not enough for foliate's renderer.
 */
export async function fontFaceCss(family: string): Promise<string> {
  if (!isCustomFontFamily(family)) return '';
  const fonts = await listFonts();
  const font = fonts.find(f => f.family === family);
  if (!font) return '';
  const withData = await ensureFontData(font);
  if (!withData.data) return '';
  let url = faceUrls.get(family);
  if (!url) {
    const repaired = repairFontData(await withData.data.arrayBuffer());
    url = URL.createObjectURL(new Blob([repaired], { type: withData.data.type || 'font/ttf' }));
    faceUrls.set(family, url);
  }
  return `@font-face { font-family: "${family}"; src: url("${url}"); }`;
}
