/**
 * IDF-corrected text merge.
 *
 * LanceDB scores BM25 with each table's own statistics, so a side row's
 * `_score` uses the side's few thousand rows, not main's millions: fresh code
 * ranks lower than it will after the fold-in. Lance gives no per-term
 * contribution, so each side hit is scored again here, from its text, with
 * the statistics of the table a fold-in would make (main's index plus the
 * side): N = N_main + N_side, df(t) = df_main(t) + df_side(t), avgdl = the
 * row-weighted mean of the two. Main's hits are scored the same way, so
 * every row of a merged answer is on one scale (with no side hit, main's
 * own scores stand: the side then only adds N_side to every term).
 *
 * Statistics come from Lance itself, one `match` query per (table, column,
 * term), cached for the snapshot (whose versions are pinned): the top rows
 * of a single-term query give idf(t) exactly (score / tf part), and two rows
 * of different length give the table's avgdl. df then follows from idf and
 * N, so no df count and no cap. Facts this relies on, checked in
 * side-index-bm25-merge.test.ts on LanceDB 0.27.2: k1 = 1.2, b = 0.75,
 * idf = ln(1 + (N − df + 0.5) / (df + 0.5)), query terms counted once, one
 * avgdl over all index partitions, `where` does not change the statistics,
 * deleted rows stay in them until `optimize`, and `phrase` scores are the
 * same BM25 sum as `match`.
 */

import type { Table as ArrowTable } from 'apache-arrow';
import type { QuerySpec, TableExecutor } from '../table-executor.js';

const K1 = 1.2;
const B = 0.75;
/** Lance's default `max_token_length`: tokens of this many bytes or more are dropped. */
const MAX_TOKEN_BYTES = 40;
/** Rows a statistics query reads (their text and score). */
const STATS_ROWS = 16;

// ---------------------------------------------------------------------------
// The analyzer of Lance's default FTS index (tantivy): simple tokenizer
// (split on anything not alphanumeric), drop long tokens, lowercase, English
// Snowball stemmer, then ASCII folding.

// Rust's `char::is_alphanumeric`. Its Unicode tables are newer than Node 20's
// ICU: the combining Latin letters U+0363–U+036F are alphabetic there.
const SPLIT = /[^\p{Alphabetic}\p{N}\u0363-\u036f]+/u;
const ALNUM = /^[\p{Alphabetic}\p{N}\u0363-\u036f]$/u;
const utf8 = new TextEncoder();

function lowerToken(tok: string): string {
  // tantivy lowercases char by char (no final-sigma rule).
  if (/^[\x00-\x7f]*$/.test(tok)) return tok.toLowerCase();
  let out = '';
  for (const ch of tok) out += ch.toLowerCase();
  return out;
}

const FOLD_SPECIAL: Record<string, string> = {
  'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ł': 'l', 'ı': 'i', 'ŀ': 'l', 'ĳ': 'ij', 'ħ': 'h', 'ŧ': 't', 'ŋ': 'n', 'ſ': 's',
};

function foldToken(tok: string): string {
  if (/^[\x00-\x7f]*$/.test(tok)) return tok;
  let out = '';
  for (const ch of tok) {
    if (ch.charCodeAt(0) < 0x80) { out += ch; continue; }
    const d = ch.normalize('NFKD').replace(/\p{M}/gu, '');
    out += /^[\x00-\x7f]+$/.test(d) ? d : (FOLD_SPECIAL[ch] ?? ch);
  }
  return out;
}

const memo = new Map<string, string | null>();

/** A token's indexed form; null for a token the index drops. */
export function analyzeToken(raw: string): string | null {
  let t = memo.get(raw);
  if (t === undefined) {
    const long = raw.length === 0 || (raw.length >= MAX_TOKEN_BYTES ? raw.length : utf8.encode(raw).length) >= MAX_TOKEN_BYTES;
    t = long ? null : foldToken(stemEnglish(lowerToken(raw)));
    if (memo.size >= 200_000) memo.clear();
    memo.set(raw, t);
  }
  return t;
}

/** A text's indexed terms in order (what the index counts as its length). */
export function analyze(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(SPLIT)) {
    const t = analyzeToken(raw);
    if (t !== null) out.push(t);
  }
  return out;
}

/** The query's distinct terms, each with a raw word that analyzes to it. */
export function queryTerms(text: string): Map<string, string> {
  const terms = new Map<string, string>();
  for (const raw of text.split(SPLIT)) {
    const t = analyzeToken(raw);
    if (t !== null && !terms.has(t)) terms.set(t, raw);
  }
  return terms;
}

/** Length of `text` in terms, and the count of each of `terms` in it. Only
 *  tokens that can analyze to a term are analyzed: the stemmer keeps an
 *  ASCII token's first two letters (lowercased), except that a second `y`
 *  can become `i` (dying → die), so other tokens just count. */
export function docStats(text: string, terms: ReadonlySet<string>): { dl: number; tf: Map<string, number> } {
  const tf = new Map<string, number>();
  // first letter → second letters a term continues with (null: any).
  const pre = new Map<number, Set<number> | null>();
  for (const t of terms) {
    const a = t.charCodeAt(0);
    if (t.length < 2 || pre.get(a) === null) { pre.set(a, null); continue; }
    const set = pre.get(a) ?? new Set<number>();
    set.add(t.charCodeAt(1));
    if (t[1] === 'i') set.add(121); // y
    pre.set(a, set);
  }
  const lc = (c: number): number => (c >= 65 && c <= 90 ? c + 32 : c);
  let dl = 0;
  const count = (raw: string): void => {
    const t = analyzeToken(raw);
    if (t !== null && terms.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
  };
  // One pass over the text; only candidate tokens are sliced and analyzed.
  let start = -1;
  let wide = false; // the token holds a non-ASCII char
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text.charCodeAt(i) : 0;
    let alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    let step = 1;
    if (c >= 0x80) {
      const cp = text.codePointAt(i)!;
      step = cp > 0xffff ? 2 : 1;
      alnum = ALNUM.test(String.fromCodePoint(cp));
      if (alnum) wide = true;
    }
    if (alnum) { if (start < 0) start = i; i += step - 1; continue; }
    if (start >= 0) {
      if (wide) {
        const raw = text.slice(start, i);
        if (analyzeToken(raw) !== null) { dl++; count(raw); }
      } else if (i - start < MAX_TOKEN_BYTES) {
        dl++;
        const second = pre.get(lc(text.charCodeAt(start)));
        if (second === null || (second && (i - start < 2 || second.has(lc(text.charCodeAt(start + 1)))))) count(text.slice(start, i));
      }
      start = -1;
      wide = false;
    }
    i += step - 1;
  }
  return { dl, tf };
}

export function idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/** One term's BM25 weight for a row, without the idf. */
function tfPart(tf: number, dl: number, avgdl: number): number {
  return (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * dl) / avgdl));
}

// ---------------------------------------------------------------------------
// English (Porter2) Snowball stemmer, as rust-stemmers' `english` (the
// algorithm tantivy's Stemmer runs). Input is lowercase.

const VOWEL = new Set(['a', 'e', 'i', 'o', 'u', 'y']);
const isV = (c: string | undefined): boolean => c !== undefined && VOWEL.has(c);

const EXCEPTION1: Record<string, string> = {
  skis: 'ski', skies: 'sky', dying: 'die', lying: 'lie', tying: 'tie', idly: 'idl', gently: 'gentl', ugly: 'ugli',
  early: 'earli', only: 'onli', singly: 'singl', sky: 'sky', news: 'news', howe: 'howe', atlas: 'atlas', cosmos: 'cosmos',
  bias: 'bias', andes: 'andes',
};
const EXCEPTION2 = new Set(['inning', 'outing', 'canning', 'herring', 'earring', 'proceed', 'exceed', 'succeed']);

const STEP2: Array<[string, string]> = [
  ['ization', 'ize'], ['ational', 'ate'], ['fulness', 'ful'], ['ousness', 'ous'], ['iveness', 'ive'],
  ['tional', 'tion'], ['biliti', 'ble'], ['lessli', 'less'], ['entli', 'ent'], ['ation', 'ate'], ['alism', 'al'],
  ['aliti', 'al'], ['ousli', 'ous'], ['iviti', 'ive'], ['fulli', 'ful'], ['enci', 'ence'], ['anci', 'ance'],
  ['abli', 'able'], ['izer', 'ize'], ['ator', 'ate'], ['alli', 'al'], ['bli', 'ble'], ['ogi', 'og'], ['li', ''],
];
const STEP3: Array<[string, string]> = [
  ['ational', 'ate'], ['tional', 'tion'], ['alize', 'al'], ['icate', 'ic'], ['iciti', 'ic'], ['ative', ''],
  ['ical', 'ic'], ['ness', ''], ['ful', ''],
];
const STEP4 = ['ement', 'ance', 'ence', 'able', 'ible', 'ment', 'ant', 'ent', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize', 'ion', 'al', 'er', 'ic'];
const STEP1B = ['eedly', 'ingly', 'edly', 'eed', 'ing', 'ed'];

/** Porter2 English stem of a lowercase word. */
export function stemEnglish(word: string): string {
  if (Object.hasOwn(EXCEPTION1, word)) return EXCEPTION1[word];
  if (word.length < 3) return word;
  // Prelude: initial y, and y after a vowel, are consonants (Y).
  let w = word.split('');
  let yFound = false;
  if (w[0] === 'y') { w[0] = 'Y'; yFound = true; }
  for (let i = 1; i < w.length; i++) if (w[i] === 'y' && isV(w[i - 1])) { w[i] = 'Y'; yFound = true; }
  // Regions.
  const regionAfter = (from: number): number => {
    let i = from;
    while (i < w.length && !isV(w[i])) i++;
    while (i < w.length && isV(w[i])) i++;
    return i < w.length ? i + 1 : w.length;
  };
  const s0 = w.join('');
  let p1: number;
  const special = ['gener', 'commun', 'arsen'].find((p) => s0.startsWith(p));
  if (special) p1 = special.length;
  else p1 = regionAfter(0);
  const p2 = regionAfter(p1);
  const str = (): string => w.join('');
  const ends = (suf: string): boolean => str().endsWith(suf);
  const setEnd = (n: number, rep: string): void => { w = w.slice(0, w.length - n).concat(rep.split('')); };
  // Short syllable ending at index `end` (exclusive).
  const shortV = (end: number): boolean => {
    const a = w[end - 3], b = w[end - 2], c = w[end - 1];
    if (end >= 3 && !isV(a) && isV(b) && c !== undefined && !isV(c) && c !== 'w' && c !== 'x' && c !== 'Y') return true;
    return end === 2 && isV(w[0]) && !isV(w[1]);
  };

  // Step 1a.
  if (ends('sses')) setEnd(4, 'ss');
  else if (ends('ied') || ends('ies')) setEnd(3, w.length > 4 ? 'i' : 'ie');
  else if (ends('us') || ends('ss')) { /* unchanged */ } else if (ends('s')) {
    if (w.slice(0, w.length - 2).some((c) => isV(c))) setEnd(1, '');
  }
  if (EXCEPTION2.has(str())) return finish(str(), yFound);

  // Step 1b.
  const suf1b = STEP1B.find((s) => ends(s));
  if (suf1b === 'eed' || suf1b === 'eedly') {
    if (w.length - suf1b.length >= p1) setEnd(suf1b.length, 'ee');
  } else if (suf1b) {
    if (w.slice(0, w.length - suf1b.length).some((c) => isV(c))) {
      setEnd(suf1b.length, '');
      if (ends('at') || ends('bl') || ends('iz')) setEnd(0, 'e');
      else if (/(bb|dd|ff|gg|mm|nn|pp|rr|tt)$/.test(str())) setEnd(1, '');
      else if (p1 === w.length && shortV(w.length)) setEnd(0, 'e');
    }
  }

  // Step 1c.
  const last = w[w.length - 1];
  if ((last === 'y' || last === 'Y') && w.length > 2 && !isV(w[w.length - 2])) w[w.length - 1] = 'i';

  // Step 2.
  for (const [suf, rep] of STEP2) {
    if (!ends(suf)) continue;
    if (w.length - suf.length >= p1) {
      if (suf === 'ogi') { if (w[w.length - 4] === 'l') setEnd(3, 'og'); } else if (suf === 'li') { if (/[cdeghkmnrt]/.test(w[w.length - 3] ?? '')) setEnd(2, ''); } else setEnd(suf.length, rep);
    }
    break;
  }

  // Step 3.
  for (const [suf, rep] of STEP3) {
    if (!ends(suf)) continue;
    if (w.length - suf.length >= p1) {
      if (suf === 'ative') { if (w.length - suf.length >= p2) setEnd(5, ''); } else setEnd(suf.length, rep);
    }
    break;
  }

  // Step 4.
  for (const suf of STEP4) {
    if (!ends(suf)) continue;
    if (w.length - suf.length >= p2) {
      if (suf === 'ion') { const c = w[w.length - 4]; if (c === 's' || c === 't') setEnd(3, ''); } else setEnd(suf.length, '');
    }
    break;
  }

  // Step 5.
  if (ends('e')) {
    const at = w.length - 1;
    if (at >= p2 || (at >= p1 && !shortV(at))) setEnd(1, '');
  } else if (ends('l')) {
    if (w.length - 1 >= p2 && w[w.length - 2] === 'l') setEnd(1, '');
  }
  return finish(str(), yFound);
}

function finish(s: string, yFound: boolean): string {
  return yFound ? s.replace(/Y/g, 'y') : s;
}

// ---------------------------------------------------------------------------
// Per-table statistics, read from Lance and cached for one pinned snapshot.

export interface TermStat {
  /** Rows of the table holding the term, as its index counts them. */
  df: number;
}

/** The BM25 statistics of one table at one pinned version: N from
 *  `rowCount`, avgdl and df(t) per column from single-term `match` queries. */
export class TableTextStats {
  private readonly terms = new Map<string, Promise<TermStat>>();
  private readonly avgdl = new Map<string, number>();
  private nRows?: Promise<number>;
  private readonly calibrating: Record<string, Promise<void> | undefined> = {};
  /** Rows whose text the analyzer here did not find the term in (a mismatch with Lance's). */
  mismatches = 0;

  constructor(private readonly exec: TableExecutor, private readonly rowCount: () => Promise<number>) {}

  n(): Promise<number> {
    this.nRows ??= this.rowCount().catch((err) => { this.nRows = undefined; throw err; });
    return this.nRows;
  }

  avgdlOf(column: string): number | undefined {
    return this.avgdl.get(column);
  }

  term(column: string, term: string, raw: string): Promise<TermStat> {
    const key = `${column}\u0000${term}`;
    let p = this.terms.get(key);
    if (!p) {
      p = this.read(column, term, raw);
      this.terms.set(key, p);
      p.catch(() => this.terms.delete(key));
    }
    return p;
  }

  /** The top rows of a single-term query, with tf and length per row. */
  private async observe(column: string, term: string, raw: string): Promise<{ rows: number; obs: Obs[] }> {
    const spec: QuerySpec = { kind: 'match', text: raw, column, select: [column, '_score'], limit: STATS_ROWS };
    const rows = await this.exec.run(spec);
    const obs: Obs[] = [];
    for (const r of rows) {
      const text = r[column];
      const s = Number(r._score);
      if (typeof text !== 'string' || !(s > 0)) continue;
      const { dl, tf } = docStats(text, new Set([term]));
      const f = tf.get(term) ?? 0;
      if (f === 0) { this.mismatches++; continue; }
      obs.push({ s, tf: f, dl, text });
    }
    return { rows: rows.length, obs };
  }

  /** Sets the column's avgdl from two of `obs` of different length. */
  private fit(column: string, obs: Obs[]): void {
    if (this.avgdl.has(column) || obs.length < 2) return;
    let lo = obs[0], hi = obs[0];
    for (const o of obs) { if (bp(o) < bp(lo)) lo = o; if (bp(o) > bp(hi)) hi = o; }
    const spread = bp(hi) - bp(lo);
    if (spread <= 1e-2 * bp(hi)) return;
    const u = (a(lo) - a(hi)) / spread;
    if (u > 0 && Number.isFinite(1 / u)) this.avgdl.set(column, 1 / u);
  }

  private async read(column: string, term: string, raw: string): Promise<TermStat> {
    const [{ rows, obs }, n] = await Promise.all([this.observe(column, term, raw), this.n()]);
    if (obs.length === 0) return { df: 0 };
    this.fit(column, obs);
    if (!this.avgdl.has(column)) {
      // A rare term's rows may not tell avgdl: the most frequent term of
      // its top row (a common one) will, once per table and column.
      this.calibrating[column] ??= (async () => {
        const counts = new Map<string, number>();
        let best: [string, number] = ['', 0];
        for (const tok of obs[0].text.split(SPLIT)) {
          const t = analyzeToken(tok);
          if (t === null) continue;
          const k = (counts.get(t) ?? 0) + 1;
          counts.set(t, k);
          if (k > best[1]) best = [tok, k];
        }
        if (best[1] > 0) this.fit(column, (await this.observe(column, analyzeToken(best[0])!, best[0])).obs);
      })().finally(() => { this.calibrating[column] = undefined; });
      await this.calibrating[column];
    }
    const avg = this.avgdl.get(column);
    // Still unknown: a term with fewer rows than the query reads is counted
    // (exact for a table with no deleted rows); else these rows' mean length
    // stands in for avgdl.
    if (avg === undefined && rows < STATS_ROWS) return { df: rows };
    const top = obs[0];
    const w = (a(top) + bp(top) / (avg ?? obs.reduce((x, o) => x + o.dl, 0) / obs.length)) / (K1 + 1);
    // idf = ln(1 + (N − df + 0.5)/(df + 0.5))  ⇒  df = (N + 1)/e^idf − 0.5
    const df = Math.max(1, Math.round((n + 1) / Math.exp(w) - 0.5));
    return { df };
  }
}

interface Obs { s: number; tf: number; dl: number; text: string }

// s = idf · tf(k1+1) / (tf + k1(1−b) + k1·b·dl·u), u = 1/avgdl. Per row:
// a + b'·u = (k1+1)·idf, a = s(tf + k1(1−b))/tf, b' = k1·b·s·dl/tf.
const a = (o: Obs): number => (o.s * (o.tf + K1 * (1 - B))) / o.tf;
const bp = (o: Obs): number => (K1 * B * o.s * o.dl) / o.tf;

// ---------------------------------------------------------------------------
// Rescoring the hits of both tables.

/** The columns whose FTS index uses the default analyzer above (the
 *  entity-name ngram index does not, and is merged by Lance's scores). */
export const BM25_COLUMNS = new Set(['contextualizedContent', 'contentSplit']);

export type TextSpec = Extract<QuerySpec, { kind: 'fts' | 'match' | 'phrase' }>;

/** `t` less column `drop` (when given). */
export function dropColumn(t: ArrowTable, drop: string | undefined): ArrowTable {
  return drop ? t.select(t.schema.fields.map((f) => f.name).filter((c) => c !== drop)) : t;
}

/** Each of `tables` (results of `spec` that also selected `spec.column`)
 *  with `_score` replaced by the score the table a fold-in makes would give
 *  its rows, less column `drop` (one added only for this). A row keeps its
 *  score where the statistics are not known or the analyzer finds no query
 *  term in it. */
export async function rescore(
  spec: TextSpec, tables: ArrowTable[], drop: string | undefined, main: TableTextStats, side: TableTextStats,
): Promise<ArrowTable[]> {
  const project = (t: ArrowTable): ArrowTable => dropColumn(t, drop);
  const q = queryTerms(spec.text);
  if (q.size === 0) return tables.map(project);
  const entries = [...q];
  const [nm, ns, statsM, statsS] = await Promise.all([
    main.n(), side.n(),
    Promise.all(entries.map(([t, raw]) => main.term(spec.column, t, raw))),
    Promise.all(entries.map(([t, raw]) => side.term(spec.column, t, raw))),
  ]);
  const am = main.avgdlOf(spec.column);
  const as = side.avgdlOf(spec.column);
  const avgdl = am !== undefined && as !== undefined ? (nm * am + ns * as) / (nm + ns) : am ?? as;
  if (avgdl === undefined) return tables.map(project);
  const n = nm + ns;
  const weight = new Map(entries.map(([t], i) => [t, idf(n, statsM[i].df + statsS[i].df)]));
  const terms = new Set(q.keys());
  return tables.map((table) => {
    const scoreCol = table.getChild('_score');
    const textCol = table.getChild(spec.column);
    if (table.numRows === 0 || !scoreCol || !textCol) return project(table);
    const scores = new Float32Array(table.numRows);
    for (let i = 0; i < table.numRows; i++) {
      const text = textCol.get(i);
      const old = Number(scoreCol.get(i));
      if (typeof text !== 'string') { scores[i] = old; continue; }
      const { dl, tf } = docStats(text, terms);
      let s = 0;
      for (const [t, f] of tf) s += weight.get(t)! * tfPart(f, dl, avgdl);
      scores[i] = s > 0 ? s : old;
    }
    // One chunk per record batch, as Table.setChild needs, built with the
    // result's own Arrow classes: LanceDB's are another module instance than
    // this package's `apache-arrow` import.
    let at = 0;
    const chunks = (scoreCol.data as any[]).map((d) => {
      const values = new d.values.constructor(d.length);
      values.set(scores.subarray(at, (at += d.length)));
      return d.clone(d.type, 0, d.length, 0, [undefined, values, undefined, undefined]);
    });
    const VectorOf = scoreCol.constructor as new (data: unknown[]) => any;
    return project(table.setChild('_score', new VectorOf(chunks)));
  });
}
