import type { Annotation } from '../types';

// Keep TXT as one unmodified text node. DOM ranges and these offsets both use UTF-16.
export const textAnchor = (start: number, end: number) => `txt:${start}:${end}`;

/** Named annotation colors; 'gold' is the default and keeps the original registry name. */
export const MARK_COLORS = [
  { id: 'gold', label: '琥珀', ink: '#956323', dark: '#e7ba65', swatch: '#d9a441' },
  { id: 'rose', label: '玫瑰', ink: '#b0466a', dark: '#f08aa8', swatch: '#d96f8f' },
  { id: 'green', label: '松绿', ink: '#3f7d54', dark: '#8fd0a3', swatch: '#6aa37a' },
  { id: 'blue', label: '靛蓝', ink: '#3f6fa8', dark: '#8fb8f0', swatch: '#6f9bcc' },
] as const;
export type MarkColor = (typeof MARK_COLORS)[number]['id'];

export function markColor(id: string | undefined): MarkColor {
  return MARK_COLORS.some(c => c.id === id) ? id as MarkColor : 'gold';
}
export function markInk(id: string | undefined, dark: boolean): string {
  const color = MARK_COLORS.find(c => c.id === markColor(id))!;
  return dark ? color.dark : color.ink;
}
/** Highlight registry name for a color. Default gold keeps the historical name. */
export function registryName(color: string | undefined): string {
  const id = markColor(color);
  return id === 'gold' ? 'iread-lines' : `iread-line-${id}`;
}
export function allRegistries(): string[] {
  return ['iread-lines', ...MARK_COLORS.filter(c => c.id !== 'gold').map(c => registryName(c.id))];
}

export function selectedText(pre: HTMLPreElement) {
  const selected = document.getSelection();
  if (!selected?.rangeCount || selected.isCollapsed || !pre.firstChild) return null;
  const range = selected.getRangeAt(0);
  if (!pre.contains(range.startContainer) || !pre.contains(range.endContainer)) return null;
  const text = range.toString();
  if (!text.trim()) return null;
  const start = range.startContainer === pre ? 0 : range.startOffset;
  return { text, cfi: textAnchor(start, start + text.length) };
}

function rangeAt(pre: HTMLPreElement, anchor: string) {
  const match = /^txt:(\d+):(\d+)$/.exec(anchor);
  const node = pre.firstChild;
  if (!match || !(node instanceof Text)) return;
  const start = Number(match[1]), end = Number(match[2]);
  if (start >= end || end > node.length) return;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
}

export function clearMarks() {
  for (const name of allRegistries()) CSS.highlights?.delete(name);
}

export function paintMarks(pre: HTMLPreElement, marks: Annotation[]) {
  if (!CSS.highlights) return;
  clearMarks();
  const groups = new Map<string, Highlight>();
  for (const mark of marks) {
    if (mark.type === 'note') continue;
    const range = rangeAt(pre, mark.cfi);
    if (!range) continue;
    const name = registryName(mark.color);
    let highlight = groups.get(name);
    if (!highlight) { highlight = new Highlight(); groups.set(name, highlight); }
    highlight.add(range);
  }
  // Always register the default registry so existing checks keep a stable entry.
  for (const name of allRegistries()) {
    const highlight = groups.get(name) ?? (name === 'iread-lines' ? new Highlight() : null);
    if (highlight) CSS.highlights.set(name, highlight);
  }
}

export function revealText(pre: HTMLPreElement, anchor: string, fraction = 0, scroller: HTMLElement = pre, topInset = 0) {
  const range = rangeAt(pre, anchor);
  CSS.highlights?.delete('iread-match');
  if (!range) {
    const rangeHeight = Math.max(0, pre.scrollHeight - Math.max(1, scroller.clientHeight - topInset));
    scroller.scrollTop = fraction * rangeHeight;
    return;
  }
  const rect = range.getClientRects()[0];
  if (rect) {
    const visibleHeight = Math.max(1, scroller.clientHeight - topInset);
    const viewTop = scroller === pre ? pre.getBoundingClientRect().top : scroller.getBoundingClientRect().top + topInset;
    scroller.scrollTop += rect.top - viewTop - visibleHeight / 3;
  }
  if (CSS.highlights) CSS.highlights.set('iread-match', new Highlight(range));
}
