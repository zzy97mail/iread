const DEVICE_KEY = 'iread.deviceId';

export function getDeviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = 'd_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

export function randomId(prefix = 'id'): string {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

const lastHlc: { value: string } = { value: '' };

/** Hybrid logical clock: fixed-width timestamp + counter + device, lexicographically comparable. */
export function nextHlc(): string {
  const now = Date.now().toString(16).padStart(12, '0');
  const prev = lastHlc.value;
  const prevTs = prev ? prev.slice(0, 12) : '';
  let counter = 1;
  if (prevTs === now) {
    counter = parseInt(prev.slice(13, 17), 16) + 1;
  } else if (prevTs > now) {
    // clock went backwards: keep the previous timestamp and bump the counter
    counter = parseInt(prev.slice(13, 17), 16) + 1;
  }
  const ts = prevTs > now ? prevTs : now;
  lastHlc.value = ts + '-' + counter.toString(16).padStart(4, '0') + '-' + getDeviceId().slice(0, 12);
  return lastHlc.value;
}

export function seedHlc(value: string) {
  if (value > lastHlc.value) lastHlc.value = value;
}

export function formatBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + ' 秒';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return `${m} 分钟`;
}

export function formatDate(ts: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function dayKey(ts: number = Date.now()): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function formatCount(n: number): string {
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + ' 亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
  return String(n);
}

export function fileExt(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

export const SUPPORTED_FORMATS = ['epub', 'pdf', 'txt', 'mobi', 'azw3', 'fb2', 'cbz', 'fbz'];

export function decodeText(buffer: ArrayBuffer): string {
  const [a, b] = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { return new TextDecoder('gb18030').decode(buffer); }
}

export function sha256Hex(buf: ArrayBuffer): Promise<string> {
  return crypto.subtle.digest('SHA-256', buf).then((d) =>
    Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join(''),
  );
}

export function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T {
  let t: ReturnType<typeof setTimeout> | undefined;
  return ((...args: never[]) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  }) as T;
}

export function countChineseChars(text: string): number {
  const norm = text.normalize('NFKC').replace(/\s+/g, '');
  return norm.length;
}

export function formatLanguageMap(x: unknown): string {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(formatLanguageMap).join('、');
  if (typeof x === 'object') {
    const keys = Object.keys(x as Record<string, unknown>);
    return keys.length ? formatLanguageMap((x as Record<string, unknown>)[keys[0]]) : '';
  }
  return '';
}

export function contributorStr(x: unknown): string {
  if (!x) return '佚名';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(contributorStr).join('、');
  const name = (x as { name?: unknown }).name;
  return name ? formatLanguageMap(name) : '佚名';
}

export function isEinkLikely(): boolean {
  const mq = window.matchMedia?.('(monochrome)').matches;
  return !!mq;
}
