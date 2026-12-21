/**
 * The line diff git uses inside `git log -L`: xdiff's Myers (xdl_do_diff with
 * no flags: common ends trimmed, lines without a match set aside, the
 * divide-and-conquer middle-snake search with its cost heuristics), then the
 * group compaction (xdl_change_compact) without the indent heuristic, then the
 * edit script (xdl_build_script). A port, so that a diff computed here from
 * two file versions places every change where git's own line tracking does.
 *
 * Lines are compared whole, newline included: a last line without "\n"
 * differs from the same text with one, as in git.
 */

/** Lines [i1, i1 + chg1) of the old file became lines [i2, i2 + chg2) of the new one (0-based). */
export interface Change { i1: number; chg1: number; i2: number; chg2: number }

/** `text` as lines, each with its "\n" (the last one may have none). An empty text has no lines. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  const lines = parts.slice(0, -1).map((l) => `${l}\n`);
  if (parts[parts.length - 1] !== '') lines.push(parts[parts.length - 1]);
  return lines;
}

const MAX_EQLIMIT = 1024;
const SIMSCAN_WINDOW = 100;
const KPDIS_RUN = 4;
const MAX_COST_MIN = 256;
const HEUR_MIN_COST = 256;
const SNAKE_CNT = 20;
const K_HEUR = 4;
const LINE_MAX = Number.MAX_SAFE_INTEGER;

function bogosqrt(n: number): number {
  let i = 1;
  for (; n > 0; n = Math.floor(n / 4)) i *= 2;
  return i;
}

/**
 * Changed-line flags of one file, xdiff's layout: index k + 1 holds line k, so
 * that lines -1 and n read as unchanged sentinels.
 */
export class Flags {
  readonly f: Uint8Array;
  constructor(readonly n: number) { this.f = new Uint8Array(n + 2); }
  get(k: number): number { return this.f[k + 1] ?? 0; }
  set(k: number, v: number): void { this.f[k + 1] = v; }
}

/** Equivalence classes of lines, shared by both files: equal lines get equal numbers. */
export function classify(a: string[], b: string[]): { ha1: number[]; ha2: number[]; count1: number[]; count2: number[] } {
  const ids = new Map<string, number>();
  const count1: number[] = [];
  const count2: number[] = [];
  const id = (l: string): number => {
    let v = ids.get(l);
    if (v === undefined) { v = ids.size; ids.set(l, v); count1.push(0); count2.push(0); }
    return v;
  };
  const ha1 = a.map((l) => { const v = id(l); count1[v]++; return v; });
  const ha2 = b.map((l) => { const v = id(l); count2[v]++; return v; });
  return { ha1, ha2, count1, count2 };
}

/** xdl_clean_mmatch: true when a line with many matches sits in a run of lines without one and should be set aside too. */
function cleanMmatch(dis: Uint8Array, i: number, s: number, e: number): boolean {
  if (i - s > SIMSCAN_WINDOW) s = i - SIMSCAN_WINDOW;
  if (e - i > SIMSCAN_WINDOW) e = i + SIMSCAN_WINDOW;
  let r: number;
  let rdis0 = 0;
  let rpdis0 = 1;
  for (r = 1; i - r >= s; r++) {
    if (!dis[i - r]) rdis0++;
    else if (dis[i - r] === 2) rpdis0++;
    else break;
  }
  if (rdis0 === 0) return false;
  let rdis1 = 0;
  let rpdis1 = 1;
  for (r = 1; i + r <= e; r++) {
    if (!dis[i + r]) rdis1++;
    else if (dis[i + r] === 2) rpdis1++;
    else break;
  }
  if (rdis1 === 0) return false;
  rdis1 += rdis0;
  rpdis1 += rpdis0;
  return rpdis1 * KPDIS_RUN < rpdis1 + rdis1;
}

interface Env { mxcost: number; snakeCnt: number; heurMin: number }
interface Split { i1: number; i2: number; minLo: boolean; minHi: boolean }

/** xdl_split: the middle snake of the box [off1, lim1) x [off2, lim2), or a good-enough split when the cost gets high. */
function split(ha1: number[], off1: number, lim1: number, ha2: number[], off2: number, lim2: number,
  kf: Float64Array, kb: Float64Array, base: number, needMin: boolean, env: Env): Split {
  const dmin = off1 - lim2;
  const dmax = lim1 - off2;
  const fmid = off1 - off2;
  const bmid = lim1 - lim2;
  const odd = ((fmid - bmid) & 1) !== 0;
  let fmin = fmid;
  let fmax = fmid;
  let bmin = bmid;
  let bmax = bmid;
  kf[base + fmid] = off1;
  kb[base + bmid] = lim1;

  for (let ec = 1; ; ec++) {
    let gotSnake = false;
    if (fmin > dmin) kf[base + --fmin - 1] = -1;
    else ++fmin;
    if (fmax < dmax) kf[base + ++fmax + 1] = -1;
    else --fmax;
    for (let d = fmax; d >= fmin; d -= 2) {
      let i1 = kf[base + d - 1] >= kf[base + d + 1] ? kf[base + d - 1] + 1 : kf[base + d + 1];
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]) { i1++; i2++; }
      if (i1 - prev1 > env.snakeCnt) gotSnake = true;
      kf[base + d] = i1;
      if (odd && bmin <= d && d <= bmax && kb[base + d] <= i1) return { i1, i2, minLo: true, minHi: true };
    }

    if (bmin > dmin) kb[base + --bmin - 1] = LINE_MAX;
    else ++bmin;
    if (bmax < dmax) kb[base + ++bmax + 1] = LINE_MAX;
    else --bmax;
    for (let d = bmax; d >= bmin; d -= 2) {
      let i1 = kb[base + d - 1] < kb[base + d + 1] ? kb[base + d - 1] : kb[base + d + 1] - 1;
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]) { i1--; i2--; }
      if (prev1 - i1 > env.snakeCnt) gotSnake = true;
      kb[base + d] = i1;
      if (!odd && fmin <= d && d <= fmax && i1 <= kf[base + d]) return { i1, i2, minLo: true, minHi: true };
    }

    if (needMin) continue;

    if (gotSnake && ec > env.heurMin) {
      let best = 0;
      let out: Split | null = null;
      for (let d = fmax; d >= fmin; d -= 2) {
        const dd = d > fmid ? d - fmid : fmid - d;
        const i1 = kf[base + d];
        const i2 = i1 - d;
        const v = (i1 - off1) + (i2 - off2) - dd;
        if (v > K_HEUR * ec && v > best && off1 + env.snakeCnt <= i1 && i1 < lim1 && off2 + env.snakeCnt <= i2 && i2 < lim2) {
          for (let k = 1; ha1[i1 - k] === ha2[i2 - k]; k++) {
            if (k === env.snakeCnt) { best = v; out = { i1, i2, minLo: true, minHi: false }; break; }
          }
        }
      }
      if (best > 0) return out!;
      best = 0;
      for (let d = bmax; d >= bmin; d -= 2) {
        const dd = d > bmid ? d - bmid : bmid - d;
        const i1 = kb[base + d];
        const i2 = i1 - d;
        const v = (lim1 - i1) + (lim2 - i2) - dd;
        if (v > K_HEUR * ec && v > best && off1 < i1 && i1 <= lim1 - env.snakeCnt && off2 < i2 && i2 <= lim2 - env.snakeCnt) {
          for (let k = 0; ha1[i1 + k] === ha2[i2 + k]; k++) {
            if (k === env.snakeCnt - 1) { best = v; out = { i1, i2, minLo: false, minHi: true }; break; }
          }
        }
      }
      if (best > 0) return out!;
    }

    if (ec >= env.mxcost) {
      let fbest = -1;
      let fbest1 = -1;
      for (let d = fmax; d >= fmin; d -= 2) {
        let i1 = Math.min(kf[base + d], lim1);
        let i2 = i1 - d;
        if (lim2 < i2) { i1 = lim2 + d; i2 = lim2; }
        if (fbest < i1 + i2) { fbest = i1 + i2; fbest1 = i1; }
      }
      let bbest = LINE_MAX;
      let bbest1 = LINE_MAX;
      for (let d = bmax; d >= bmin; d -= 2) {
        let i1 = Math.max(off1, kb[base + d]);
        let i2 = i1 - d;
        if (i2 < off2) { i1 = off2 + d; i2 = off2; }
        if (i1 + i2 < bbest) { bbest = i1 + i2; bbest1 = i1; }
      }
      if ((lim1 + lim2) - bbest < fbest - (off1 + off2)) return { i1: fbest1, i2: fbest - fbest1, minLo: true, minHi: false };
      return { i1: bbest1, i2: bbest - bbest1, minLo: false, minHi: true };
    }
  }
}

// ---------------------------------------------------------------------------
// Compaction (xdl_change_compact, no indent heuristic) and the edit script
// ---------------------------------------------------------------------------

/** Where compaction may not look: a slide that would need a line outside the window. */
export class OutOfWindow extends Error {}

interface Side { ha: number[]; flags: Flags; n: number; openTop: boolean; openBottom: boolean }
interface Group { start: number; end: number }

const groupInit = (s: Side): Group => {
  const g = { start: 0, end: 0 };
  while (s.flags.get(g.end)) g.end++;
  return g;
};
const groupNext = (s: Side, g: Group): boolean => {
  if (g.end === s.n) return false;
  g.start = g.end + 1;
  for (g.end = g.start; s.flags.get(g.end); g.end++);
  return true;
};
const groupPrevious = (s: Side, g: Group): boolean => {
  if (g.start === 0) return false;
  g.end = g.start - 1;
  for (g.start = g.end; s.flags.get(g.start - 1); g.start--);
  return true;
};
function slideDown(s: Side, g: Group): boolean {
  if (g.end === s.n && s.openBottom) throw new OutOfWindow();
  if (g.end < s.n && s.ha[g.start] === s.ha[g.end]) {
    s.flags.set(g.start++, 0);
    s.flags.set(g.end++, 1);
    while (s.flags.get(g.end)) g.end++;
    return true;
  }
  return false;
}
function slideUp(s: Side, g: Group): boolean {
  if (g.start === 0 && s.openTop) throw new OutOfWindow();
  if (g.start > 0 && s.ha[g.start - 1] === s.ha[g.end - 1]) {
    s.flags.set(--g.start, 1);
    s.flags.set(--g.end, 0);
    while (s.flags.get(g.start - 1)) g.start--;
    return true;
  }
  return false;
}

function compactSide(s: Side, o: Side): void {
  const g = groupInit(s);
  const go = groupInit(o);
  const bug = (what: string): never => { throw new Error(`diff compaction: ${what}`); };
  for (;;) {
    if (g.end !== g.start) {
      let groupsize: number;
      let earliestEnd: number;
      let endMatchingOther: number;
      do {
        groupsize = g.end - g.start;
        endMatchingOther = -1;
        while (slideUp(s, g)) if (!groupPrevious(o, go)) bug('group sync broken sliding up');
        earliestEnd = g.end;
        if (go.end > go.start) endMatchingOther = g.end;
        for (;;) {
          if (!slideDown(s, g)) break;
          if (!groupNext(o, go)) bug('group sync broken sliding down');
          if (go.end > go.start) endMatchingOther = g.end;
        }
      } while (groupsize !== g.end - g.start);
      if (g.end !== earliestEnd && endMatchingOther !== -1) {
        while (go.end === go.start) {
          if (!slideUp(s, g)) bug('match disappeared');
          if (!groupPrevious(o, go)) bug('group disappeared');
        }
      }
    }
    if (!groupNext(s, g)) break;
    if (!groupNext(o, go)) bug('group sync broken moving to next group');
  }
}

/** xdl_build_script: the changes the two flag arrays describe, in file order. */
function buildScript(f1: Flags, f2: Flags): Change[] {
  const out: Change[] = [];
  for (let i1 = f1.n, i2 = f2.n; i1 >= 0 || i2 >= 0; i1--, i2--) {
    if (f1.get(i1 - 1) || f2.get(i2 - 1)) {
      const l1 = i1;
      while (f1.get(i1 - 1)) i1--;
      const l2 = i2;
      while (f2.get(i2 - 1)) i2--;
      out.push({ i1, chg1: l1 - i1, i2, chg2: l2 - i2 });
    }
  }
  return out.reverse();
}

/**
 * Compact the changed-line flags of two files (old first, as git does) and
 * return the edit script. `open` marks a window whose top or bottom is not the
 * file's: a slide that reaches it throws OutOfWindow.
 */
export function compactAndScript(ha1: number[], f1: Flags, ha2: number[], f2: Flags, open = { top: false, bottom: false }): Change[] {
  const s1: Side = { ha: ha1, flags: f1, n: f1.n, openTop: open.top, openBottom: open.bottom };
  const s2: Side = { ha: ha2, flags: f2, n: f2.n, openTop: open.top, openBottom: open.bottom };
  compactSide(s1, s2);
  compactSide(s2, s1);
  return buildScript(f1, f2);
}

/** The changes from `a` to `b` (lines as splitLines gives them), as git's line tracking computes them. */
export function diffLines(a: string[], b: string[]): Change[] {
  const { ha1, ha2, count1, count2 } = classify(a, b);
  const n1 = a.length;
  const n2 = b.length;
  const f1 = new Flags(n1);
  const f2 = new Flags(n2);

  // xdl_trim_ends
  const lim = Math.min(n1, n2);
  let dstart = 0;
  while (dstart < lim && ha1[dstart] === ha2[dstart]) dstart++;
  let suffix = 0;
  while (suffix < lim - dstart && ha1[n1 - 1 - suffix] === ha2[n2 - 1 - suffix]) suffix++;
  const dend1 = n1 - suffix - 1;
  const dend2 = n2 - suffix - 1;

  // xdl_cleanup_records
  const dis1 = new Uint8Array(n1 + 1);
  const dis2 = new Uint8Array(n2 + 1);
  let mlim = Math.min(bogosqrt(n1), MAX_EQLIMIT);
  for (let i = dstart; i <= dend1; i++) {
    const nm = count2[ha1[i]];
    dis1[i] = nm === 0 ? 0 : nm >= mlim ? 2 : 1;
  }
  mlim = Math.min(bogosqrt(n2), MAX_EQLIMIT);
  for (let i = dstart; i <= dend2; i++) {
    const nm = count1[ha2[i]];
    dis2[i] = nm === 0 ? 0 : nm >= mlim ? 2 : 1;
  }
  const rindex1: number[] = [];
  const rha1: number[] = [];
  for (let i = dstart; i <= dend1; i++) {
    if (dis1[i] === 1 || (dis1[i] === 2 && !cleanMmatch(dis1, i, dstart, dend1))) { rindex1.push(i); rha1.push(ha1[i]); } else f1.set(i, 1);
  }
  const rindex2: number[] = [];
  const rha2: number[] = [];
  for (let i = dstart; i <= dend2; i++) {
    if (dis2[i] === 1 || (dis2[i] === 2 && !cleanMmatch(dis2, i, dstart, dend2))) { rindex2.push(i); rha2.push(ha2[i]); } else f2.set(i, 1);
  }

  // xdl_recs_cmp, with an explicit stack (the boxes are disjoint, so the order does not matter)
  const nr1 = rha1.length;
  const nr2 = rha2.length;
  const ndiags = nr1 + nr2 + 3;
  const kf = new Float64Array(ndiags);
  const kb = new Float64Array(ndiags);
  const base = nr2 + 1;
  const env: Env = { mxcost: Math.max(bogosqrt(ndiags), MAX_COST_MIN), snakeCnt: SNAKE_CNT, heurMin: HEUR_MIN_COST };
  const stack: Array<[number, number, number, number, boolean]> = [[0, nr1, 0, nr2, false]];
  while (stack.length > 0) {
    let [off1, lim1, off2, lim2, needMin] = stack.pop()!;
    while (off1 < lim1 && off2 < lim2 && rha1[off1] === rha2[off2]) { off1++; off2++; }
    while (off1 < lim1 && off2 < lim2 && rha1[lim1 - 1] === rha2[lim2 - 1]) { lim1--; lim2--; }
    if (off1 === lim1) {
      for (; off2 < lim2; off2++) f2.set(rindex2[off2], 1);
    } else if (off2 === lim2) {
      for (; off1 < lim1; off1++) f1.set(rindex1[off1], 1);
    } else {
      const s = split(rha1, off1, lim1, rha2, off2, lim2, kf, kb, base, needMin, env);
      stack.push([s.i1, lim1, s.i2, lim2, s.minHi]);
      stack.push([off1, s.i1, off2, s.i2, s.minLo]);
    }
  }
  return compactAndScript(ha1, f1, ha2, f2);
}
