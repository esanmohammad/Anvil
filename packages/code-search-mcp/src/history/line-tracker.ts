/**
 * One step of `git log -L` line tracking: given the changes a commit made to a
 * file (as myers.ts / unified-diff.ts place them) and a line range in the
 * commit's version, whether the commit touched the range and where the range
 * was in the parent's version. The set arithmetic of git's line-log.c
 * (diff_ranges_filter_touched, range_set_map_across_diff), for one range.
 */

import type { Change } from './myers.js';

/** Old and new line texts by 0-based line number (undefined: not known). */
export interface LineText { old: (i: number) => string | undefined; new: (i: number) => string | undefined }

/** Lines [start, end) of a file, 0-based; never empty. */
export interface Span { start: number; end: number }

export interface Step {
  /** The changes that touched the range, in file order; none means the commit left it alone. */
  touched: Change[];
  /** The range in the parent's version; null when every line of it was added by the commit. */
  parent: Span | null;
}

/** git's ranges_overlap; an empty change span [s, s) overlaps when start < s < end. */
const overlaps = (s: number, e: number, span: Span): boolean => !(e <= span.start || span.end <= s);

export function trackStep(span: Span, changes: Change[]): Step {
  const touched = changes.filter((c) => overlaps(c.i2, c.i2 + c.chg2, span));

  // The range minus the touched changes' new lines...
  const pieces: Array<[number, number]> = [];
  let start = span.start;
  const end = span.end;
  let j = 0;
  while (start < end) {
    while (j < touched.length && start >= touched[j].i2 + touched[j].chg2) j++;
    if (j >= touched.length || end < touched[j].i2) { pieces.push([start, end]); break; }
    const t0 = touched[j].i2;
    const t1 = touched[j].i2 + touched[j].chg2;
    if (start >= t0) start = t1;
    else if (end > t0) { pieces.push([start, t0]); start = t1; }
    else { pieces.push([start, end]); break; }
  }
  // ...moved by the changes above each piece...
  const moved: Array<[number, number]> = [];
  let offset = 0;
  let k = 0;
  for (const [s, e] of pieces) {
    while (k < changes.length && s >= changes[k].i2) { offset += changes[k].chg1 - changes[k].chg2; k++; }
    moved.push([s + offset, e + offset]);
  }
  // ...plus the touched changes' old lines.
  for (const c of touched) if (c.chg1 > 0) moved.push([c.i1, c.i1 + c.chg1]);
  moved.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of moved) {
    if (s === e) continue;
    const last = merged[merged.length - 1];
    if (!last || last[1] < s) merged.push([s, e]);
    else if (last[1] < e) last[1] = e;
  }
  // One stretch always (the pieces and old lines are adjacent in order); the hull covers any other case.
  const parent = merged.length === 0 ? null : { start: merged[0][0], end: merged[merged.length - 1][1] };
  return { touched, parent };
}

export interface ExcerptLine {
  sign: '-' | '+' | ' ' | '…';
  /** 1-based line numbers in the parent's (old) and the commit's (new) version. */
  old?: number;
  new?: number;
  /** The line's text without its "\n"; for "…", how many unchanged lines are left out. */
  text: string;
  /** The line has no "\n" (last line of the file). */
  noEol?: boolean;
}

/**
 * What a commit did to the range: each touched change's removed lines and its
 * added lines inside the range, and the range's unchanged lines between them
 * (unchanged lines whose text is not known are counted on one "…" line).
 */
export function excerpt(span: Span, touched: Change[], changes: Change[], text: LineText): ExcerptLine[] {
  const out: ExcerptLine[] = [];
  const oldOf = (n: number): number => {
    let off = 0;
    for (const c of changes) { if (c.i2 + c.chg2 > n) break; off += c.chg1 - c.chg2; }
    return n + off;
  };
  const line = (sign: ExcerptLine['sign'], t: string | undefined, o?: number, nn?: number): ExcerptLine => {
    const s = t ?? '';
    return { sign, ...(o !== undefined ? { old: o + 1 } : {}), ...(nn !== undefined ? { new: nn + 1 } : {}), text: s.replace(/\n$/, ''), ...(t !== undefined && !t.endsWith('\n') ? { noEol: true } : {}) };
  };
  let prevEnd: number | null = null;
  for (const c of touched) {
    if (prevEnd !== null) {
      let unknown = 0;
      for (let n = Math.max(prevEnd, span.start); n < Math.min(c.i2, span.end); n++) {
        const t = text.new(n);
        if (t === undefined) { unknown++; continue; }
        if (unknown > 0) { out.push({ sign: '…', text: String(unknown) }); unknown = 0; }
        out.push(line(' ', t, oldOf(n), n));
      }
      if (unknown > 0) out.push({ sign: '…', text: String(unknown) });
    }
    for (let o = c.i1; o < c.i1 + c.chg1; o++) out.push(line('-', text.old(o), o));
    for (let n = Math.max(c.i2, span.start); n < Math.min(c.i2 + c.chg2, span.end); n++) out.push(line('+', text.new(n), undefined, n));
    prevEnd = c.i2 + c.chg2;
  }
  return out;
}
