/**
 * Zoekt's answer as grep_code reports it: per file the repo folder, path,
 * match count, matching lines and Zoekt's score; totals; a fixed order; and the pure
 * function that fits the ordered list into maxResults and maxTokens.
 */

import type { LanguageSuggestion } from './errors.js';
import type { RawFileMatch } from './proto.js';

/** Characters (Unicode code points) of a line's text kept before it is cut. */
export const LINE_TEXT_MAX_CHARS = 300;
/** Appended to a cut line's text. */
export const LINE_CUT_MARKER = ' […]';

export interface GrepLine {
  /** 1-based. */
  line: number;
  /** The line without its "\n" (and without a "\r" before it), cut at LINE_TEXT_MAX_CHARS. Invalid UTF-8 reads as U+FFFD. */
  text: string;
  /** False for a context line. */
  match: boolean;
  /** True when the text was cut; it then ends with LINE_CUT_MARKER. */
  cut: boolean;
}

export interface GrepFile {
  /** Repo folder name. */
  repo: string;
  /** Path relative to the repo root, "/"-separated (invalid UTF-8 in a name reads as U+FFFD). */
  path: string;
  /** Language Zoekt stores for the file ("" if none). */
  language: string;
  /** Commit the file was indexed at (hex), "" if Zoekt gave none. */
  commit: string;
  /** Non-overlapping matches in the file (a match spanning lines counts once). */
  matchCount: number;
  /** Zoekt's score of the file for the query (RawFileMatch.score): the order of the files, highest first. */
  score: number;
  /** Sorted, distinct 1-based lines the matches span. */
  matchLines: readonly number[];
  /**
   * The matching lines, each once, plus context lines when asked, in line
   * order. Decoded on first access (cheap to skip for files not shown).
   */
  readonly lines: readonly GrepLine[];
}

export interface GrepTotals {
  /** Sum of matchCount over every file. */
  matches: number;
  files: number;
  /** Distinct repos with a matching file. */
  repos: number;
}

export interface GrepResult {
  /** Computed from every match Zoekt found, before any limit: exact, unless capped. */
  totals: GrepTotals;
  /**
   * True when more than maxMatches matches exist: Zoekt stopped early (the
   * shards already started still finish, so the counts found can be several
   * times maxMatches), totals are lower bounds and files a sample.
   */
  capped: boolean;
  /** The match cap of the search (CODE_SEARCH_GREP_MAX_MATCHES). */
  maxMatches: number;
  /** Every matching file (when capped: a sample, each file whole; when replyLimited: those that fit): Zoekt's score descending, then repo, then path. */
  files: readonly GrepFile[];
  /**
   * Set at or below the cap when every matching file is over the reply limit
   * (CODE_SEARCH_GREP_MAX_REPLY_BYTES): Zoekt returns whole lines, and very
   * long ones (minified code) make its answer large; or when more than
   * maxFiles files have more than RANKED_MAX_MATCHES matches. `files` then holds at
   * most maxFiles files of the repos first by name, then path, as many as fit
   * in one answer (a repo over it by itself skipped; none when none fits),
   * the same for every call; `totals` still count every file.
   */
  replyLimited?: {
    /** The folders of every repo with a matching file. */
    repos: readonly string[];
    /** True when fewer than maxFiles files fit, so fewer came back. */
    fewer: boolean;
    /** True when more than RANKED_MAX_MATCHES matches: every file is not fetched, whatever its size. */
    manyMatches: boolean;
  };
  contextLines: number;
  /** Language names searched. */
  languages: string[];
  /** Language values that name no language, with close names; ignored. */
  unknownLanguages: LanguageSuggestion[];
  /** Wall time of the call, queue included. */
  elapsedMs: number;
}

const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The fixed order: Zoekt's score for the query descending (the order Zoekt
 * itself ranks files in, index.SortFiles, without its display-only boost of a
 * novel file extension), then repo, then path, so ties are deterministic.
 */
export function compareFiles(a: Pick<GrepFile, 'score' | 'repo' | 'path'>, b: Pick<GrepFile, 'score' | 'repo' | 'path'>): number {
  return (a.score > b.score ? -1 : a.score < b.score ? 1 : 0) || byStr(a.repo, b.repo) || byStr(a.path, b.path);
}

export function totalsOf(files: readonly Pick<GrepFile, 'matchCount' | 'repo'>[]): GrepTotals {
  let matches = 0;
  const repos = new Set<string>();
  for (const f of files) { matches += f.matchCount; repos.add(f.repo); }
  return { matches, files: files.length, repos: repos.size };
}

/** A line's text from its bytes: "\r" before the end dropped, cut at LINE_TEXT_MAX_CHARS. */
export function lineText(buf: Buffer, start: number, end: number): { text: string; cut: boolean } {
  if (end > start && buf[end - 1] === 0x0d) end--;
  // 4 bytes per code point at most, and an invalid byte reads as one U+FFFD: a
  // prefix of MAX*4+4 bytes always holds MAX+1 code points if the line has them.
  const limit = Math.min(end, start + LINE_TEXT_MAX_CHARS * 4 + 4);
  const s = buf.toString('utf8', start, limit);
  let n = 0;
  let i = 0;
  while (i < s.length && n < LINE_TEXT_MAX_CHARS) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length ? 2 : 1;
    n++;
  }
  if (i >= s.length && limit === end) return { text: s, cut: false };
  return { text: s.slice(0, i) + LINE_CUT_MARKER, cut: true };
}

class ZoektFile implements GrepFile {
  // Private: the response buffer stays out of JSON and inspection.
  readonly #buf: Buffer;
  readonly #chunks: readonly number[];
  #decoded: GrepLine[] | null = null;

  constructor(
    readonly repo: string,
    readonly path: string,
    readonly language: string,
    readonly commit: string,
    readonly matchCount: number,
    readonly matchLines: readonly number[],
    readonly score: number,
    buf: Buffer,
    chunks: readonly number[],
  ) {
    this.#buf = buf;
    this.#chunks = chunks;
  }

  get lines(): readonly GrepLine[] {
    if (this.#decoded) return this.#decoded;
    const buf = this.#buf, chunks = this.#chunks;
    const match = new Set(this.matchLines);
    const byLine = new Map<number, GrepLine>();
    for (let c = 0; c < chunks.length; c += 3) {
      const end = chunks[c + 1];
      let line = chunks[c + 2];
      let pos = chunks[c];
      while (pos < end) {
        let nl = buf.indexOf(0x0a, pos);
        if (nl < 0 || nl >= end) nl = end;
        if (!byLine.has(line)) byLine.set(line, { line, ...lineText(buf, pos, nl), match: match.has(line) });
        pos = nl + 1;
        line++;
      }
    }
    // A zero-width match at the end of the file (after its last "\n", or in an
    // empty file) is on a line with no bytes, which no chunk holds: empty text.
    for (const l of this.matchLines) if (!byLine.has(l)) byLine.set(l, { line: l, text: '', match: true, cut: false });
    this.#decoded = [...byLine.values()].sort((a, b) => a.line - b.line);
    return this.#decoded;
  }

  toJSON(): Omit<GrepFile, 'lines' | 'score'> & { lines: readonly GrepLine[] } {
    const { repo, path, language, commit, matchCount, matchLines, lines } = this;
    return { repo, path, language, commit, matchCount, matchLines, lines };
  }
}

/** Files from Zoekt's FileMatches, repo names mapped to folders, in the fixed order. */
export function toGrepFiles(buf: Buffer, raw: readonly RawFileMatch[], folderOf: (zoektRepo: string) => string): GrepFile[] {
  return raw
    .map((f) => new ZoektFile(folderOf(f.repository), f.path, f.language, f.version, f.matchCount, f.matchLines, f.score, buf, f.chunks))
    .sort(compareFiles);
}

// ----------------------------------------------------------------- limits --

export interface GrepLimits {
  /** Files shown at most (>= 1). */
  maxResults: number;
  /** Estimated tokens of the shown files at most (>= 1). */
  maxTokens: number;
  /** "lines" (default) shows lines; "files" shows counts only. */
  mode?: 'lines' | 'files';
  /** Token cost of one file's heading; default estimateTokens(`### repo/path (N matches)\n`). */
  headingTokens?: (file: GrepFile) => number;
  /** Token cost of line `index` of file.lines as shown; default lineTokens(file.lines[index]). */
  lineTokens?: (file: GrepFile, index: number) => number;
}

export interface GrepShownFile {
  file: GrepFile;
  /** Lines shown, a prefix of file.lines (empty in "files" mode). */
  lines: readonly GrepLine[];
  /** file.lines.length - lines.length in "lines" mode, 0 in "files" mode. */
  linesOmitted: number;
}

export interface GrepPage {
  /** The result's totals, unchanged. */
  totals: GrepTotals;
  /** A prefix of result.files, in order. */
  files: GrepShownFile[];
  /** Files not shown. */
  filesOmitted: number;
  /** True exactly when something was left out: a file, or (in "lines" mode) a line of a shown file. */
  truncated: boolean;
}

/** Characters / 4, rounded up: a common estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function defaultHeadingTokens(f: GrepFile): number {
  return estimateTokens(`### ${f.repo}/${f.path} (${f.matchCount} match${f.matchCount === 1 ? '' : 'es'})\n`);
}

/** Token cost of one shown line: `N: text\n` (context lines `N- text\n`). */
export function lineTokens(l: GrepLine): number {
  return estimateTokens(`${l.line}${l.match ? ':' : '-'} ${l.text}\n`);
}

/**
 * Fits the ordered files into the limits, in order: whole files while they
 * fit; the first file that does not fit is shown with the lines that do (its
 * heading at least, if that fits), and nothing after it. Pure: totals and
 * files are never changed, and the same input gives the same page.
 */
export function applyLimits(result: Pick<GrepResult, 'totals' | 'files'>, limits: GrepLimits): GrepPage {
  const { maxResults, maxTokens } = limits;
  if (!Number.isInteger(maxResults) || maxResults < 1) throw new RangeError('maxResults must be an integer >= 1');
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new RangeError('maxTokens must be an integer >= 1');
  const linesMode = (limits.mode ?? 'lines') === 'lines';
  const heading = limits.headingTokens ?? defaultHeadingTokens;
  const lineCost = limits.lineTokens ?? ((f: GrepFile, i: number) => lineTokens(f.lines[i]));
  const shown: GrepShownFile[] = [];
  let budget = maxTokens;
  let cut = false;
  for (const file of result.files) {
    if (shown.length >= maxResults) break;
    const h = heading(file);
    if (h > budget) { cut = true; break; }
    budget -= h;
    if (!linesMode) { shown.push({ file, lines: [], linesOmitted: 0 }); continue; }
    const all = file.lines;
    let n = 0;
    while (n < all.length) {
      const t = lineCost(file, n);
      if (t > budget) break;
      budget -= t;
      n++;
    }
    shown.push({ file, lines: n === all.length ? all : all.slice(0, n), linesOmitted: all.length - n });
    if (n < all.length) { cut = true; break; }
  }
  const filesOmitted = result.files.length - shown.length;
  return { totals: result.totals, files: shown, filesOmitted, truncated: cut || filesOmitted > 0 || shown.some((s) => s.linesOmitted > 0) };
}
