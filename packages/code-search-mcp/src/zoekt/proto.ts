/**
 * Minimal protobuf codec for the zoekt.webserver.v1 messages grep_code uses.
 *
 * Field numbers come from the vendored protos (protos/zoekt/webserver/v1/,
 * sourcebot-dev/zoekt @ 2566953f, Apache-2.0); zoekt-proto.test.ts checks every
 * number in FIELDS against them. Hand-written instead of a generated client so
 * the only new dependency is the gRPC transport, and so a large SearchResponse
 * is walked in place: per file only the counts, line numbers and the byte
 * offsets of each chunk's text are read; text is decoded later, only for the
 * files a caller shows.
 */

export const FIELDS = {
  SearchRequest: { query: 1, opts: 2 },
  ListRequest: { query: 1, opts: 2 },
  ListOptions: { field: 1 },
  Q: { regexp: 2, language: 4, const: 5, repo_set: 10, substring: 13, and: 14, or: 15, not: 16, branch: 17 },
  Regexp: { regexp: 1, file_name: 2, content: 3, case_sensitive: 4 },
  Substring: { pattern: 1, case_sensitive: 2, file_name: 3, content: 4 },
  Language: { language: 1 },
  RepoSet: { set: 1 },
  And: { children: 1 },
  Or: { children: 1 },
  Not: { child: 1 },
  Branch: { pattern: 1, exact: 2 },
  SearchOptions: {
    shard_max_match_count: 3, total_max_match_count: 4, shard_repo_max_match_count: 5, max_wall_time: 6,
    max_doc_display_count: 8, num_context_lines: 9, chunk_matches: 10, max_match_display_count: 16,
  },
  Duration: { seconds: 1, nanos: 2 },
  SearchResponse: { stats: 1, files: 3 },
  Stats: {
    crashes: 3, duration: 4, file_count: 5, files_considered: 7, files_skipped: 9,
    shards_scanned: 10, shards_skipped: 11, match_count: 13, flush_reason: 17,
  },
  FileMatch: { score: 1, file_name: 3, repository: 4, chunk_matches: 7, language: 12, version: 15 },
  ChunkMatch: { content: 1, content_start: 2, file_name: 3, ranges: 4 },
  Range: { start: 1, end: 2 },
  Location: { byte_offset: 1, line_number: 2 },
  ListResponse: { repos: 1, crashes: 3 },
  RepoListEntry: { repository: 1, stats: 3 },
  RepoStats: { shards: 2 },
  Repository: { name: 2, source: 4, branches: 5 },
  RepositoryBranch: { name: 1, version: 2 },
} as const;

/** ListOptions.RepoListField.REPO_LIST_FIELD_REPOS */
export const REPO_LIST_FIELD_REPOS = 1;

// ---------------------------------------------------------------- query --

/** A structured Zoekt query (zoekt.webserver.v1.Q), only the atoms grep_code sends. */
export type ZoektQ =
  | { substring: { pattern: string; caseSensitive: boolean; fileName?: boolean; content?: boolean } }
  | { regexp: { regexp: string; caseSensitive: boolean; fileName?: boolean; content?: boolean } }
  | { language: string }
  | { repoSet: readonly string[] }
  | { branch: { pattern: string; exact: boolean } }
  | { and: readonly ZoektQ[] }
  | { or: readonly ZoektQ[] }
  | { not: ZoektQ }
  | { const: boolean };

export interface ZoektSearchOptions {
  /** A shard stops before its next document at this many matches; -1: no cap (0 would become 100,000 in Zoekt's SetDefaults). */
  shardMaxMatchCount: number;
  /** No new shard is searched once the matches found are more than this; -1: no cap. */
  totalMaxMatchCount: number;
  /** 0: no per-repo cap. */
  shardRepoMaxMatchCount: number;
  /** Files returned at most, Zoekt's best first (Stats still count every file); 0: no display cap. */
  maxDocDisplayCount: number;
  /** 0: no display cap. */
  maxMatchDisplayCount: number;
  numContextLines: number;
  chunkMatches: boolean;
  /** 0: no wall-time limit. */
  maxWallTimeMs: number;
}

// --------------------------------------------------------------- writer --

const enc = new TextEncoder();

function varint(n: bigint | number): number[] {
  // Negative int64 values are written as their 64-bit two's complement (10 bytes).
  let v = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

class Writer {
  private parts: Uint8Array[] = [];
  private tag(field: number, wire: number): void { this.parts.push(Uint8Array.from(varint((field << 3) | wire))); }
  /** A varint field, written even when 0 (a oneof member must be present). */
  varint(field: number, n: number): this {
    this.tag(field, 0);
    this.parts.push(Uint8Array.from(varint(n)));
    return this;
  }
  /** A proto3 scalar: 0 is the default and is left out. */
  int(field: number, n: number): this { return n !== 0 ? this.varint(field, n) : this; }
  bool(field: number, b: boolean | undefined): this { return b ? this.int(field, 1) : this; }
  bytes(field: number, b: Uint8Array): this {
    this.tag(field, 2);
    this.parts.push(Uint8Array.from(varint(b.length)), b);
    return this;
  }
  string(field: number, s: string): this { return s === '' ? this : this.bytes(field, enc.encode(s)); }
  message(field: number, w: Writer): this { return this.bytes(field, w.finish()); }
  finish(): Uint8Array {
    const len = this.parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

function writeQ(q: ZoektQ): Writer {
  const F = FIELDS;
  const w = new Writer();
  if ('substring' in q) {
    const s = q.substring;
    w.message(F.Q.substring, new Writer().string(F.Substring.pattern, s.pattern).bool(F.Substring.case_sensitive, s.caseSensitive)
      .bool(F.Substring.file_name, s.fileName).bool(F.Substring.content, s.content));
  } else if ('regexp' in q) {
    const r = q.regexp;
    w.message(F.Q.regexp, new Writer().string(F.Regexp.regexp, r.regexp).bool(F.Regexp.file_name, r.fileName)
      .bool(F.Regexp.content, r.content).bool(F.Regexp.case_sensitive, r.caseSensitive));
  } else if ('language' in q) {
    w.message(F.Q.language, new Writer().string(F.Language.language, q.language));
  } else if ('repoSet' in q) {
    const set = new Writer();
    // map<string, bool>: one entry message (key = 1, value = 2) per repo.
    for (const name of q.repoSet) set.message(F.RepoSet.set, new Writer().string(1, name).bool(2, true));
    w.message(F.Q.repo_set, set);
  } else if ('branch' in q) {
    w.message(F.Q.branch, new Writer().string(F.Branch.pattern, q.branch.pattern).bool(F.Branch.exact, q.branch.exact));
  } else if ('and' in q || 'or' in q) {
    const children = 'and' in q ? q.and : q.or;
    const list = new Writer();
    for (const c of children) list.message(F.And.children, writeQ(c));
    w.message('and' in q ? F.Q.and : F.Q.or, list);
  } else if ('not' in q) {
    w.message(F.Q.not, new Writer().message(F.Not.child, writeQ(q.not)));
  } else if ('const' in q) {
    w.varint(F.Q.const, q.const ? 1 : 0);
  }
  return w;
}

function writeDuration(ms: number): Writer {
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1e6);
  return new Writer().int(FIELDS.Duration.seconds, seconds).int(FIELDS.Duration.nanos, nanos);
}

export function encodeSearchRequest(q: ZoektQ, o: ZoektSearchOptions): Buffer {
  const F = FIELDS.SearchOptions;
  const opts = new Writer()
    .int(F.shard_max_match_count, o.shardMaxMatchCount)
    .int(F.total_max_match_count, o.totalMaxMatchCount)
    .int(F.shard_repo_max_match_count, o.shardRepoMaxMatchCount)
    .int(F.max_doc_display_count, o.maxDocDisplayCount)
    .int(F.num_context_lines, o.numContextLines)
    .bool(F.chunk_matches, o.chunkMatches)
    .int(F.max_match_display_count, o.maxMatchDisplayCount);
  if (o.maxWallTimeMs > 0) opts.message(F.max_wall_time, writeDuration(o.maxWallTimeMs));
  const req = new Writer().message(FIELDS.SearchRequest.query, writeQ(q)).message(FIELDS.SearchRequest.opts, opts);
  return Buffer.from(req.finish());
}

/** List every repo (or those with a document matching `q`) with its name, source directory and branches. */
export function encodeListRequest(q: ZoektQ = { const: true }): Buffer {
  const req = new Writer()
    .message(FIELDS.ListRequest.query, writeQ(q))
    .message(FIELDS.ListRequest.opts, new Writer().int(FIELDS.ListOptions.field, REPO_LIST_FIELD_REPOS));
  return Buffer.from(req.finish());
}

// --------------------------------------------------------------- reader --

/** Walks the fields of one message in place. */
export class Reader {
  pos: number;
  constructor(readonly buf: Buffer, start = 0, readonly end = buf.length) { this.pos = start; }
  done(): boolean { return this.pos >= this.end; }
  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (this.pos >= this.end) throw new Error('protobuf: truncated varint');
      const b = this.buf[this.pos++];
      // Above 2^53 precision is lost; no field read here gets that large.
      result += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return result;
      shift += 7;
      if (shift > 63) throw new Error('protobuf: varint too long');
    }
  }
  /** Next field: its number and wire type. */
  tag(): { field: number; wire: number } {
    const t = this.varint();
    return { field: Math.floor(t / 8), wire: t & 7 };
  }
  /** Bounds of a length-delimited value, consumed. */
  span(): [number, number] {
    const len = this.varint();
    const s = this.pos;
    if (s + len > this.end) throw new Error('protobuf: truncated field');
    this.pos = s + len;
    return [s, s + len];
  }
  string(): string { const [s, e] = this.span(); return this.buf.toString('utf8', s, e); }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.span();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`protobuf: unsupported wire type ${wire}`);
    if (this.pos > this.end) throw new Error('protobuf: truncated field');
  }
}

export interface ZoektStats {
  crashes: number;
  durationMs: number;
  fileCount: number;
  filesConsidered: number;
  filesSkipped: number;
  shardsScanned: number;
  shardsSkipped: number;
  matchCount: number;
  flushReason: number;
}

/** One FileMatch, read without decoding its text. */
export interface RawFileMatch {
  /**
   * Zoekt's score of the file for the query (FileMatch.score, Zoekt's default
   * formula: query-dependent signals such as whole-word and symbol matches,
   * then the repo rank and the file's place in its shard as tiebreakers).
   */
  score: number;
  repository: string;
  path: string;
  language: string;
  version: string;
  /** Content ranges (one per non-overlapping match); file-name chunks are left out. */
  matchCount: number;
  /** Sorted, distinct 1-based lines the content ranges span. */
  matchLines: number[];
  /**
   * Each content chunk's text in the response buffer, as flat triples:
   * [start byte, end byte, first line number, ...] (flat to stay small when a
   * search returns millions of matches).
   */
  chunks: number[];
}

export interface RawSearchResponse {
  buf: Buffer;
  stats: ZoektStats;
  files: RawFileMatch[];
}

function readDurationMs(r: Reader): number {
  const [s, e] = r.span();
  const d = new Reader(r.buf, s, e);
  let ms = 0;
  while (!d.done()) {
    const { field, wire } = d.tag();
    if (field === FIELDS.Duration.seconds && wire === 0) ms += d.varint() * 1000;
    else if (field === FIELDS.Duration.nanos && wire === 0) ms += d.varint() / 1e6;
    else d.skip(wire);
  }
  return ms;
}

function readStats(r: Reader): ZoektStats {
  const F = FIELDS.Stats;
  const st: ZoektStats = { crashes: 0, durationMs: 0, fileCount: 0, filesConsidered: 0, filesSkipped: 0, shardsScanned: 0, shardsSkipped: 0, matchCount: 0, flushReason: 0 };
  const [s, e] = r.span();
  const m = new Reader(r.buf, s, e);
  while (!m.done()) {
    const { field, wire } = m.tag();
    if (wire === 2 && field === F.duration) { st.durationMs = readDurationMs(m); continue; }
    if (wire !== 0) { m.skip(wire); continue; }
    const v = m.varint();
    switch (field) {
      case F.crashes: st.crashes = v; break;
      case F.file_count: st.fileCount = v; break;
      case F.files_considered: st.filesConsidered = v; break;
      case F.files_skipped: st.filesSkipped = v; break;
      case F.shards_scanned: st.shardsScanned = v; break;
      case F.shards_skipped: st.shardsSkipped = v; break;
      case F.match_count: st.matchCount = v; break;
      case F.flush_reason: st.flushReason = v; break;
      default: break;
    }
  }
  return st;
}

function readLocationLine(r: Reader): number {
  const [s, e] = r.span();
  const m = new Reader(r.buf, s, e);
  let line = 0;
  while (!m.done()) {
    const { field, wire } = m.tag();
    if (field === FIELDS.Location.line_number && wire === 0) line = m.varint();
    else m.skip(wire);
  }
  return line;
}

function readFileMatch(buf: Buffer, start: number, end: number): RawFileMatch {
  const F = FIELDS.FileMatch, C = FIELDS.ChunkMatch;
  const f: RawFileMatch = { score: 0, repository: '', path: '', language: '', version: '', matchCount: 0, matchLines: [], chunks: [] };
  const lines: number[] = [];
  const r = new Reader(buf, start, end);
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === F.score && wire === 1) {
      if (r.pos + 8 > r.end) throw new Error('protobuf: truncated field');
      f.score = buf.readDoubleLE(r.pos);
      r.pos += 8;
      continue;
    }
    if (wire !== 2) { r.skip(wire); continue; }
    if (field === F.repository) f.repository = r.string();
    else if (field === F.file_name) f.path = r.string();
    else if (field === F.language) f.language = r.string();
    else if (field === F.version) f.version = r.string();
    else if (field === F.chunk_matches) {
      const [cs, ce] = r.span();
      const c = new Reader(buf, cs, ce);
      let content: [number, number] = [cs, cs];
      let firstLine = 0;
      let fileName = false;
      const ranges: Array<[number, number]> = [];
      while (!c.done()) {
        const t = c.tag();
        if (t.field === C.content && t.wire === 2) content = c.span();
        else if (t.field === C.content_start && t.wire === 2) firstLine = readLocationLine(c);
        else if (t.field === C.file_name && t.wire === 0) fileName = c.varint() !== 0;
        else if (t.field === C.ranges && t.wire === 2) {
          const [rs, re] = c.span();
          const rr = new Reader(buf, rs, re);
          let a = 0, b = 0;
          while (!rr.done()) {
            const u = rr.tag();
            if (u.field === FIELDS.Range.start && u.wire === 2) a = readLocationLine(rr);
            else if (u.field === FIELDS.Range.end && u.wire === 2) b = readLocationLine(rr);
            else rr.skip(u.wire);
          }
          ranges.push([a, Math.max(a, b)]);
        } else c.skip(t.wire);
      }
      if (fileName) continue; // a match on the file name, not the content
      f.matchCount += ranges.length;
      for (const [a, b] of ranges) for (let l = a; l <= b; l++) lines.push(l);
      f.chunks.push(content[0], content[1], firstLine);
    } else r.skip(wire);
  }
  lines.sort((x, y) => x - y);
  for (let i = 0; i < lines.length; i++) if (i === 0 || lines[i] !== lines[i - 1]) f.matchLines.push(lines[i]);
  return f;
}

export function decodeSearchResponse(buf: Buffer): RawSearchResponse {
  const out: RawSearchResponse = {
    buf,
    stats: { crashes: 0, durationMs: 0, fileCount: 0, filesConsidered: 0, filesSkipped: 0, shardsScanned: 0, shardsSkipped: 0, matchCount: 0, flushReason: 0 },
    files: [],
  };
  const r = new Reader(buf);
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === FIELDS.SearchResponse.stats && wire === 2) out.stats = readStats(r);
    else if (field === FIELDS.SearchResponse.files && wire === 2) {
      const [s, e] = r.span();
      out.files.push(readFileMatch(buf, s, e));
    } else r.skip(wire);
  }
  return out;
}

export interface ZoektRepo {
  name: string;
  /** Directory zoekt-git-index read the repo from. */
  source: string;
  /** Commit of the first indexed branch. */
  commit: string;
  /** Index shards holding the repo (RepoStats.shards; 0 when not sent). */
  shards: number;
}

export function decodeListResponse(buf: Buffer): { repos: ZoektRepo[]; crashes: number } {
  const repos: ZoektRepo[] = [];
  let crashes = 0;
  const r = new Reader(buf);
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === FIELDS.ListResponse.crashes && wire === 0) { crashes = r.varint(); continue; }
    if (field !== FIELDS.ListResponse.repos || wire !== 2) { r.skip(wire); continue; }
    const [s, e] = r.span();
    const entry = new Reader(buf, s, e);
    const out: ZoektRepo = { name: '', source: '', commit: '', shards: 0 };
    let listed = false;
    while (!entry.done()) {
      const t = entry.tag();
      if (t.field === FIELDS.RepoListEntry.stats && t.wire === 2) {
        const [ss, se] = entry.span();
        const stats = new Reader(buf, ss, se);
        while (!stats.done()) {
          const v = stats.tag();
          if (v.field === FIELDS.RepoStats.shards && v.wire === 0) out.shards = stats.varint();
          else stats.skip(v.wire);
        }
        continue;
      }
      if (t.field !== FIELDS.RepoListEntry.repository || t.wire !== 2) { entry.skip(t.wire); continue; }
      const [rs, re] = entry.span();
      const repo = new Reader(buf, rs, re);
      listed = true;
      while (!repo.done()) {
        const u = repo.tag();
        if (u.wire === 2 && u.field === FIELDS.Repository.name) out.name = repo.string();
        else if (u.wire === 2 && u.field === FIELDS.Repository.source) out.source = repo.string();
        else if (u.wire === 2 && u.field === FIELDS.Repository.branches && out.commit === '') {
          const [bs, be] = repo.span();
          const b = new Reader(buf, bs, be);
          while (!b.done()) {
            const v = b.tag();
            if (v.wire === 2 && v.field === FIELDS.RepositoryBranch.version) out.commit = b.string();
            else b.skip(v.wire);
          }
        } else repo.skip(u.wire);
      }
    }
    if (listed) repos.push(out);
  }
  return { repos, crashes };
}
