/**
 * Side index: daily UTC time windows for fold-ins and their heavy steps.
 * `HH:MM-HH:MM`, UTC, may cross midnight; no DST.
 */

/** A daily window, minutes after 00:00 UTC; `end` < `start` crosses midnight. */
export interface FoldWindow { start: number; end: number }

/** Parse `HH:MM-HH:MM` (UTC). Empty → null (no window). Equal ends = all day. */
export function parseFoldWindow(spec: string | undefined): FoldWindow | null {
  const s = (spec ?? '').trim();
  if (s === '') return null;
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(s);
  const mins = m ? [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])] : null;
  if (!m || Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59) {
    throw new Error(`[knowledge-core] fold window '${s}' is not HH:MM-HH:MM (UTC)`);
  }
  return { start: mins![0], end: mins![1] };
}

/** Start of the occurrence of `w` that contains `now`, or null outside it. */
export function windowStartAt(w: FoldWindow, now: Date): Date | null {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const at = (dayOffset: number): Date => new Date(day + dayOffset * 86_400_000 + w.start * 60_000);
  if (w.start === w.end) return at(m >= w.start ? 0 : -1);
  if (w.start < w.end) return m >= w.start && m < w.end ? at(0) : null;
  if (m >= w.start) return at(0);
  return m < w.end ? at(-1) : null;
}

/** Start of the first occurrence of `w` that begins after `now`. */
export function nextWindowStart(w: FoldWindow, now: Date): Date {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = new Date(day + w.start * 60_000);
  return today.getTime() > now.getTime() ? today : new Date(today.getTime() + 86_400_000);
}
