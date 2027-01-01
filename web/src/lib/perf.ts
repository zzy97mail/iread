/** Lightweight browser performance marks; safe in environments without performance.mark. */
export function perfMark(name: string) {
  try {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(`iread:${name}`);
    }
  } catch { /* performance API may be unavailable in an older WebView */ }
}

export function perfMeasure(name: string, startName: string, endName: string) {
  try {
    if (typeof performance === 'undefined' || typeof performance.measure !== 'function') return;
    performance.measure(`iread:${name}`, `iread:${startName}`, `iread:${endName}`);
  } catch { /* no-op when marks are missing */ }
}
