import { useEffect, useRef } from 'react';
import { recordSession } from './db';
import { dayKey } from './util';

// Each checkpoint replaces the same book/start row rather than adding its duration twice.
export function useReadingClock(bookId: string, enabled: boolean, idleSeconds: number, scannedChars?: () => number) {
  const flush = useRef<() => Promise<void>>(async () => {});
  const interact = useRef<() => void>(() => {});
  const writes = useRef(Promise.resolve());
  const status = useRef({ failed: false }).current;
  const charsRef = useRef(scannedChars);
  charsRef.current = scannedChars;
  useEffect(() => {
    if (!enabled) return;
    const timeout = Math.max(30, Math.min(600, idleSeconds || 120)) * 1000;
    let start = Date.now(), last = start, activity = start, active = 0, checkpoint = 0, charsSaved = 0;
    let visible = !document.hidden;
    const save = (end: number) => {
      const seconds = Math.floor(active / 1000);
      if (!seconds) return;
      const chars = charsRef.current ? Math.max(0, Math.round(charsRef.current())) : 0;
      // A chapter can complete after the last 15-second checkpoint but within
      // the same floored second. Persist the new char total in that case too.
      if (seconds === checkpoint && chars === charsSaved) return;
      checkpoint = seconds;
      charsSaved = chars;
      const row = { bookId, startedAt: start, endedAt: end, activeSeconds: seconds, chars: chars || undefined, dayKey: dayKey(start) };
      writes.current = writes.current.then(() => recordSession(row)).catch(() => {
        status.failed = true;
        if (start === row.startedAt) checkpoint = 0;
      });
    };
    const tick = (force = false) => {
      const now = Date.now();
      // Long gaps represent a suspended tab or system sleep, not reading time.
      const until = visible && now - last <= 3000 ? Math.min(now, activity + timeout) : last;
      if (dayKey(now) !== dayKey(start)) {
        const midnight = new Date(now).setHours(0, 0, 0, 0);
        active += Math.max(0, Math.min(until, midnight) - last);
        save(last < midnight ? midnight : last);
        start = Math.max(last, midnight);
        last = start;
        active = checkpoint = charsSaved = 0;
      }
      active += Math.max(0, until - last);
      last = now;
      if (force || active - checkpoint * 1000 >= 15000 || now >= activity + timeout) save(now);
    };
    const touch = () => { tick(); activity = last; };
    interact.current = touch;
    const visibility = () => {
      tick(true);
      visible = !document.hidden;
      if (visible) activity = last;
    };
    const finish = () => tick(true);
    flush.current = async () => { finish(); await writes.current; };
    const controller = new AbortController();
    const { signal } = controller;
    for (const name of ['pointerdown', 'keydown', 'wheel', 'touchmove', 'scroll']) {
      document.addEventListener(name, touch, { signal, capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', visibility, { signal });
    window.addEventListener('pagehide', finish, { signal });
    const timer = window.setInterval(() => tick(), 1000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      finish();
      interact.current = () => {};
      flush.current = async () => { await writes.current; };
    };
  }, [bookId, enabled, idleSeconds, status]);
  return { interact, async finish() {
    await flush.current();
    if (status.failed) { status.failed = false; throw new Error('阅读记录未完整保存'); }
  } };
}
