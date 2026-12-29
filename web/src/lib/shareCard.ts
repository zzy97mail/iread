import type { ReaderSettings } from '../types';
import { MARK_COLORS } from './textAnchors';

export type ShareCardInput = {
  title: string;
  author?: string;
  cover?: string;
  text: string;
  note?: string;
  label: string;
  location?: string;
  date?: number;
  color?: string;
};

type ShareTheme = ReaderSettings['theme'];

const palettes: Record<ShareTheme, { bg: string; fg: string; muted: string; line: string; accent: string }> = {
  paper: { bg: '#fbfaf6', fg: '#1c1c1c', muted: '#77736b', line: '#e5e0d6', accent: '#111111' },
  sepia: { bg: '#f4ead8', fg: '#3a3328', muted: '#84765e', line: '#dcc9ab', accent: '#5a4730' },
  night: { bg: '#181818', fg: '#ececec', muted: '#a3a3a3', line: '#333333', accent: '#ececec' },
  oled: { bg: '#000000', fg: '#f2f2f2', muted: '#aaaaaa', line: '#2a2a2a', accent: '#f2f2f2' },
  eink: { bg: '#ffffff', fg: '#000000', muted: '#444444', line: '#bbbbbb', accent: '#000000' },
};

function colorInk(id: string | undefined, theme: ShareTheme, accent: string) {
  if (theme === 'eink' || theme === 'oled' || theme === 'night') return accent;
  return MARK_COLORS.find(color => color.id === id)?.ink ?? accent;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!paragraph) { lines.push(''); continue; }
    let line = '';
    for (const char of Array.from(paragraph)) {
      if (line && ctx.measureText(line + char).width > maxWidth) {
        lines.push(line);
        line = char;
      } else line += char;
    }
    if (line) lines.push(line);
  }
  return lines;
}

function drawLines(ctx: CanvasRenderingContext2D, lines: string[], x: number, y: number, lineHeight: number, maxLines: number) {
  const visible = lines.slice(0, maxLines);
  if (lines.length > maxLines && visible.length) {
    let last = visible[visible.length - 1];
    while (last && ctx.measureText(`${last}…`).width > ctx.canvas.width - 180) last = last.slice(0, -1);
    visible[visible.length - 1] = `${last}…`;
  }
  visible.forEach((line, index) => ctx.fillText(line, x, y + index * lineHeight));
  return y + visible.length * lineHeight;
}

async function loadCover(src?: string) {
  if (!src) return null;
  return new Promise<HTMLImageElement | null>(resolve => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = src;
  });
}

/** Render a 1080x1440 reading card locally; no network request is made. */
export async function renderShareCard(input: ShareCardInput, theme: ShareTheme = 'paper'): Promise<Blob | null> {
  const palette = palettes[theme];
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1440;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'top';
  const margin = 90;
  const accent = colorInk(input.color, theme, palette.accent);
  ctx.fillStyle = accent;
  ctx.fillRect(margin, 116, 10, 120);
  ctx.fillStyle = palette.fg;
  ctx.font = '600 46px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.fillText(`${input.label}`, margin + 30, 116);
  ctx.fillStyle = palette.muted;
  ctx.font = '26px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.fillText('iRead · 阅读记录', margin + 30, 178);

  const cover = await loadCover(input.cover);
  const coverWidth = cover ? 230 : 0;
  if (cover) {
    const width = coverWidth;
    const height = width * 4 / 3;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.18)';
    ctx.shadowBlur = 28;
    ctx.shadowOffsetY = 10;
    ctx.drawImage(cover, canvas.width - margin - width, 260, width, height);
    ctx.restore();
  }
  const titleWidth = canvas.width - margin * 2 - coverWidth - (cover ? 44 : 0);
  ctx.fillStyle = palette.fg;
  ctx.font = '700 58px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const titleY = 260;
  const afterTitle = drawLines(ctx, wrapLines(ctx, input.title, titleWidth), margin, titleY, 76, 3);
  ctx.fillStyle = palette.muted;
  ctx.font = '30px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.fillText(input.author || '未知作者', margin, afterTitle + 8);

  const dividerY = Math.max(afterTitle + 78, cover ? 650 : 520);
  ctx.strokeStyle = palette.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(margin, dividerY);
  ctx.lineTo(canvas.width - margin, dividerY);
  ctx.stroke();

  let y = dividerY + 64;
  ctx.fillStyle = palette.fg;
  ctx.font = '42px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const body = input.text || input.note || '';
  y = drawLines(ctx, wrapLines(ctx, body, canvas.width - margin * 2), margin, y, 70, 8);
  if (input.note && input.note !== input.text) {
    y += 28;
    ctx.fillStyle = palette.muted;
    ctx.font = '26px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText('想法', margin, y);
    y += 46;
    ctx.fillStyle = palette.fg;
    ctx.font = '34px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    y = drawLines(ctx, wrapLines(ctx, input.note, canvas.width - margin * 2), margin, y, 52, 6);
  }

  const footerY = canvas.height - 128;
  ctx.strokeStyle = palette.line;
  ctx.beginPath();
  ctx.moveTo(margin, footerY - 42);
  ctx.lineTo(canvas.width - margin, footerY - 42);
  ctx.stroke();
  ctx.fillStyle = palette.muted;
  ctx.font = '25px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const date = input.date ? new Date(input.date).toLocaleDateString('zh-CN') : new Date().toLocaleDateString('zh-CN');
  ctx.fillText([date, input.location].filter(Boolean).join(' · '), margin, footerY);
  ctx.fillStyle = accent;
  ctx.font = '600 28px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('iRead', canvas.width - margin, footerY - 2);
  ctx.textAlign = 'left';

  return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/png'));
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Prefer the system share sheet on supported phones; otherwise download the PNG. */
export async function shareCard(input: ShareCardInput, theme: ShareTheme = 'paper'): Promise<'shared' | 'downloaded' | 'cancelled' | null> {
  const blob = await renderShareCard(input, theme);
  if (!blob) return null;
  const name = `iread-${input.label}-${Date.now()}.png`;
  const file = new File([blob], name, { type: 'image/png' });
  const nav = navigator as Navigator & { canShare?: (data: { files: File[] }) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: `《${input.title}》` });
      return 'shared';
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') return 'cancelled';
    }
  }
  downloadBlob(blob, name);
  return 'downloaded';
}

export { downloadBlob };
