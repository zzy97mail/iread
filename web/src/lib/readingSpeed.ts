/** Above this rate we treat a session as skimming/page-flipping, not reading. */
export const MAX_READING_CHARS_PER_MINUTE = 3000;

/** Whether a session has a plausible characters-per-minute rate for speed stats. */
export function isPlausibleReadingSpeed(chars: number | undefined, activeSeconds: number): boolean {
  const count = Number.isFinite(chars) ? Math.max(0, Math.round(chars ?? 0)) : 0;
  if (count <= 0 || !Number.isFinite(activeSeconds) || activeSeconds <= 0) return false;
  return count / activeSeconds * 60 <= MAX_READING_CHARS_PER_MINUTE;
}
