/**
 * Side-index test model, written from the design alone, without reading the
 * implementation.
 *
 * What is here:
 * - a seeded world of repos of generated TypeScript-like files, committed per
 *   run and chunked by the REAL chunker (`chunkChangedFiles`);
 * - a deterministic 16-dimension embedder that refuses texts holding
 *   REFUSE_MARK (the guardrail case: `manifest.blocked`);
 * - T(G), digest(row) and the multiset invariant I(G);
 * - `SideIndexSystem`, the one interface the tests drive, with two bindings:
 *   - `reference`: a model of the write path on real LanceDB tables
 *     (manifest, side run, fold-in, rollback, verify, atomic publish), with the
 *     five planted bugs behind `SIDE_TEST_MUTANT=<n>`;
 *   - `indexer`: the real buildKB + embedChunks with `CODE_SEARCH_SIDE_INDEX=1`, driven through its settings;
 * - the reference merging executor and a reader pinned to a manifest;
 * - `runHistory`: one seeded random history with every check.
 *
 * Binding contract for the `indexer` system (the only things this harness
 * assumes about the indexer beyond the names above):
 * - Crash injection goes through `setSideIndexCrashHook`: the run throws
 *   an Error whose message contains `injected crash at <point>` when it
 *   reaches the point (one of CRASH_POINTS; the indexer names the temp-manifest point
 *   `after-temp-manifest-write`, see INDEXER_CRASH_POINT); no hook = no crash.
 * - `SIDE_TEST_MUTANT=<n>` switches on planted bug n (MUTANTS).
 * - A fold-in is forced with these settings: `CODE_SEARCH_FOLD_WINDOW=`
 *   (empty: no window fold-in), `CODE_SEARCH_SIDE_MAX_ROWS=1` (size trigger);
 *   heavy steps with `CODE_SEARCH_FOLD_HEAVY_WINDOW` covering now.
 * - The manifest is `side_manifest.json` in the project's blob store
 *   (`getKnowledgeBasePath(project)`), the tables `chunks` and `chunks_side`
 *   in `<basePath>/lancedb`.
 * Select it with `SIDE_IMPL=indexer`; the default is `indexer` once
 * `dist/side-index/side-run.js` exists, else `reference`.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CodeChunk } from '../types.js';
import { chunkChangedFiles } from '../chunker.js';
import { VectorStore, contentHash, identifierParts } from '../vector-store.js';
import { LocalExecutor, type IndexInfo, type QuerySpec, type TableExecutor } from '../table-executor.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The columns a reader returns (`CHUNK_COLUMNS` of vector-store.ts). */
export const CHUNK_COLUMNS = [
  'id', 'filePath', 'repoName', 'project', 'startLine', 'endLine', 'content', 'contextPrefix',
  'contextualizedContent', 'language', 'entityType', 'entityName', 'parentEntity', 'tokens',
] as const;

/** Injected crash points, in the order a run reaches them. */
export const SIDE_CRASH_POINTS = [
  'after-main-delete', 'after-side-add', 'after-side-optimize', 'inside-verify',
  'after-temp-manifest', 'before-rename', 'after-rename-before-signal',
] as const;
export const FOLD_CRASH_POINTS = ['after-fold-add', 'after-optimize', 'after-side-clear'] as const;
export const CRASH_POINTS = [...FOLD_CRASH_POINTS, ...SIDE_CRASH_POINTS] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];
/** The harness's crash point names as the indexer.s `SideCrashPoint` spells them. */
const INDEXER_CRASH_POINT: Partial<Record<CrashPoint, string>> = { 'after-temp-manifest': 'after-temp-manifest-write' };

/** The five planted bugs (`SIDE_TEST_MUTANT=<n>`). */
export const MUTANTS: Record<number, string> = {
  1: 'skip one main delete batch',
  2: 'skip side delete',
  3: 'publish before verify',
  4: 'open latest instead of the pinned version',
  5: 'keep tombstone after a revert by key',
};

export const PROJECT = 'sidefx';
export const DIMS = 16;
/** A chunk whose text holds this is refused by the embedder (manifest `blocked`). */
export const REFUSE_MARK = 'zzrefusezz';
const MANIFEST_FILE = 'side_manifest.json';

export class InjectedCrash extends Error {
  constructor(readonly point: CrashPoint) {
    super(`injected crash at ${point}`);
    this.name = 'InjectedCrash';
  }
}
/** A second run while one is in progress (the 409 of `trackedIndex`). */
export class RunBusyError extends Error {
  constructor() { super('index run already in progress'); this.name = 'RunBusyError'; }
}

// ---------------------------------------------------------------------------
// Seeds and randomness
// ---------------------------------------------------------------------------

export interface Rng {
  next(): number;
  int(n: number): number;
  range(lo: number, hi: number): number;
  chance(p: number): boolean;
  pick<T>(arr: readonly T[]): T;
}

/** mulberry32: small, fast, seedable. */
export function makeRng(seed: number): Rng {
  let a = (seed >>> 0) || 0x9e3779b9;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    range: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
  };
}

/** `SIDE_SEED=<n>` replays one seed; otherwise `count` fresh seeds from a
 *  printed base (`SIDE_SEED_BASE=<n>` fixes the base). */
export function seedList(count: number, label: string): number[] {
  const one = process.env.SIDE_SEED;
  if (one !== undefined && one !== '') {
    console.error(`[${label}] replaying SIDE_SEED=${Number(one)}`);
    return [Number(one)];
  }
  const base = process.env.SIDE_SEED_BASE ? Number(process.env.SIDE_SEED_BASE) : randomBytes(3).readUIntBE(0, 3) * 1000;
  console.error(`[${label}] seeds ${base}..${base + count - 1} (replay one with SIDE_SEED=<n>)`);
  return Array.from({ length: count }, (_, i) => base + i);
}

export function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// ---------------------------------------------------------------------------
// Digests, rows, embedder
// ---------------------------------------------------------------------------

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function norm(v: unknown): unknown {
  if (typeof v === 'bigint') return Number(v);
  if (v === undefined || v === null) return '';
  return v;
}

/** digest(row): sha256 over the canonical JSON of every reader column. */
export function rowDigest(row: Record<string, unknown>): string {
  return sha256(JSON.stringify(CHUNK_COLUMNS.map((c) => norm(row[c]))));
}

/** The reader columns of a chunk, as the writer stores them (addChunks). */
export function chunkColumns(c: CodeChunk): Record<string, unknown> {
  return {
    id: c.id, filePath: c.filePath, repoName: c.repoName, project: c.project,
    startLine: c.startLine, endLine: c.endLine, content: c.content, contextPrefix: c.contextPrefix,
    contextualizedContent: c.contextualizedContent, language: c.language, entityType: c.entityType,
    entityName: c.entityName ?? '', parentEntity: c.parentEntity ?? '', tokens: c.tokens,
  };
}
export const chunkDigest = (c: CodeChunk): string => rowDigest(chunkColumns(c));

/** A full table row (every column addChunks writes). */
export function tableRow(c: CodeChunk, vector: number[]): Record<string, unknown> {
  return {
    ...chunkColumns(c),
    vector,
    contentSplit: identifierParts(c.contextualizedContent),
    contentHash: contentHash(c.contextualizedContent),
  };
}

export const isRefused = (text: string): boolean => text.includes(REFUSE_MARK);

/** Deterministic embedding of a text (the same text always gets the same vector). */
export function embedText(text: string): number[] {
  const h = createHash('sha256').update(text).digest();
  return Array.from({ length: DIMS }, (_, i) => (h[i] - 127.5) / 127.5);
}

// ---------------------------------------------------------------------------
// The world: repos of generated files, and their commits
// ---------------------------------------------------------------------------

export type Tree = Map<string, string>;
const WORDS = [
  'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango',
];
const cap = (w: string): string => w[0].toUpperCase() + w.slice(1);

export function treeKey(tree: Tree): string {
  return sha256(JSON.stringify([...tree.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

export class World {
  readonly repos = new Map<string, Tree>();
  /** Every text a file ever had, oldest first (revert targets). */
  readonly history = new Map<string, string[]>();
  private n = 0;

  constructor(private readonly rng: Rng) {}

  static initial(rng: Rng): World {
    const w = new World(rng);
    const repos = rng.range(3, 8);
    for (let i = 0; i < repos; i++) w.addRepo();
    return w;
  }

  private uid(): number { return ++this.n; }
  private word(): string { return this.rng.pick(WORDS); }

  private definition(): string {
    const r = this.rng; const n = this.uid(); const w = (): string => this.word();
    const refuse = r.chance(0.02) ? ` ${REFUSE_MARK}` : '';
    switch (r.int(4)) {
      case 0: {
        const v = w();
        return `export function ${w()}${cap(w())}${n}(a: number, b: string): number {\n  const ${v}Value = a + ${n};\n  // ${w()} ${w()} ${w()}${refuse}\n  return ${v}Value * ${r.range(2, 9)};\n}\n`;
      }
      case 1:
        return `export class ${cap(w())}${cap(w())}${n} {\n  private ${w()} = '${w()} ${w()}';\n  ${w()}Method(x: number): number {\n    // ${w()} ${w()}${refuse}\n    return x + ${n};\n  }\n}\n`;
      case 2:
        return `export const ${w().toUpperCase()}_${w().toUpperCase()}_${n} = '${w()} ${w()} ${w()}${refuse}';\n`;
      default:
        return `export interface ${cap(w())}${n} {\n  ${w()}: string;\n  ${w()}: number; // ${w()} ${w()}${refuse}\n}\n`;
    }
  }

  private fileText(): string {
    const imports = this.rng.chance(0.6) ? `import { ${cap(this.word())} } from './${this.word()}';\n\n` : '';
    const defs = Array.from({ length: this.rng.range(1, 4) }, () => this.definition());
    return imports + defs.join('\n');
  }

  private newPath(): string {
    return this.rng.chance(0.5) ? `src/${this.word()}/${this.word()}${this.uid()}.ts` : `${this.word()}${this.uid()}.ts`;
  }

  setFile(repo: string, path: string, text: string): void {
    this.repos.get(repo)!.set(path, text);
    const key = `${repo}\u0000${path}`;
    const h = this.history.get(key) ?? [];
    h.push(text);
    this.history.set(key, h);
  }

  addRepo(name = `svc-${this.word()}-${this.uid()}`, tree?: Tree): string {
    this.repos.set(name, new Map());
    if (tree) for (const [p, t] of tree) this.setFile(name, p, t);
    else for (let i = this.rng.range(2, 6); i > 0; i--) this.setFile(name, this.newPath(), this.fileText());
    return name;
  }

  private anyFile(): { repo: string; path: string } | null {
    const repos = [...this.repos.entries()].filter(([, t]) => t.size > 0);
    if (repos.length === 0) return null;
    const [repo, tree] = this.rng.pick(repos);
    return { repo, path: this.rng.pick([...tree.keys()]) };
  }

  /** One random world edit (file and repo operations). */
  edit(): string {
    const r = this.rng;
    const x = r.next();
    const repoNames = [...this.repos.keys()];
    if (repoNames.length === 0 || x < 0.03) return `add repo ${this.addRepo()}`;
    if (x < 0.05 && repoNames.length > 1) {
      const name = r.pick(repoNames); this.repos.delete(name); return `delete repo ${name}`;
    }
    if (x < 0.07) {
      const name = r.pick(repoNames); const tree = this.repos.get(name)!;
      this.repos.delete(name);
      const to = r.chance(0.5) ? `org${this.uid()}__${name}` : `svc-${this.word()}-${this.uid()}`;
      this.addRepo(to, tree);
      return `rename repo ${name} -> ${to}`;
    }
    const f = this.anyFile();
    if (x < 0.25 || !f) {
      const repo = r.pick(repoNames); const path = this.newPath();
      this.setFile(repo, path, this.fileText()); return `add file ${repo}/${path}`;
    }
    const tree = this.repos.get(f.repo)!;
    if (x < 0.60) {
      const lines = tree.get(f.path)!.split('\n');
      const where = r.pick(['top', 'middle', 'bottom'] as const);
      const at = where === 'top' ? 0 : where === 'middle' ? Math.floor(lines.length / 2) : Math.max(0, lines.length - 1);
      const kind = r.pick(['insert', 'delete', 'change'] as const);
      if (kind === 'insert') {
        lines.splice(at, 0, r.chance(0.5) ? this.definition() : `// ${this.word()} ${this.word()} ${this.word()}`);
      } else if (kind === 'delete' && lines.length > 1) {
        lines.splice(at, 1);
      } else {
        const line = lines[at] ?? '';
        const word = WORDS.find((w) => line.includes(w));
        lines[at] = word ? line.replace(word, this.word()) : `${line} // ${this.word()}`;
      }
      this.setFile(f.repo, f.path, lines.join('\n'));
      return `modify ${f.repo}/${f.path} (${kind} ${where})`;
    }
    if (x < 0.70) { tree.delete(f.path); return `delete file ${f.repo}/${f.path}`; }
    if (x < 0.80) {
      const to = this.newPath(); const text = tree.get(f.path)!;
      tree.delete(f.path); this.setFile(f.repo, to, text);
      return `rename file ${f.repo}/${f.path} -> ${to}`;
    }
    if (x < 0.95) {
      // Revert: a file (present or deleted) back to an earlier text.
      const candidates = [...this.history.entries()].filter(([key, texts]) => {
        const [repo, path] = key.split('\u0000');
        const now = this.repos.get(repo)?.get(path);
        return this.repos.has(repo) && texts.some((t) => t !== now);
      });
      if (candidates.length > 0) {
        const [key, texts] = r.pick(candidates);
        const [repo, path] = key.split('\u0000');
        const now = this.repos.get(repo)!.get(path);
        const text = r.pick(texts.filter((t) => t !== now));
        this.setFile(repo, path, text);
        return `revert ${repo}/${path}${now === undefined ? ' (was deleted)' : ''}`;
      }
    }
    const to = r.pick(repoNames);
    const path = r.chance(0.5) ? f.path : this.newPath();
    this.setFile(to, path, tree.get(f.path)!);
    return `copy ${f.repo}/${f.path} -> ${to}/${path}`;
  }
}

/** Commits of the world as the systems see them: sha → tree, and each repo's head. */
export class Commits {
  readonly trees = new Map<string, Tree>();
  readonly heads = new Map<string, string>();
  private readonly headKeys = new Map<string, string>();

  /** Commit every changed repo and drop removed ones (through `system`). */
  async sync(world: World, system: SideIndexSystem): Promise<void> {
    for (const name of [...this.heads.keys()]) {
      if (!world.repos.has(name)) {
        await system.removeRepo(name);
        this.heads.delete(name); this.headKeys.delete(name);
      }
    }
    for (const [name, tree] of world.repos) {
      const key = treeKey(tree);
      if (this.headKeys.get(name) === key) continue;
      const snapshot = new Map(tree);
      const sha = await system.commit(name, snapshot, this.heads.get(name));
      this.trees.set(sha, snapshot);
      this.heads.set(name, sha);
      this.headKeys.set(name, key);
    }
  }
}

// ---------------------------------------------------------------------------
// The chunk oracle: T(G) through the real chunker
// ---------------------------------------------------------------------------

export interface Expected {
  /** digest → count: T(G) minus refused chunks. */
  counts: Map<string, number>;
  byDigest: Map<string, CodeChunk>;
  chunks: CodeChunk[];
  /** Chunks the embedder refuses (must be listed in manifest.blocked). */
  refused: CodeChunk[];
  rangeKeys: Set<string>;
  fileKeys: Set<string>;
  files: Array<{ repoName: string; filePath: string }>;
  size: number;
}

export const rangeKey = (r: { repoName: string; filePath: string; startLine: number; endLine: number; entityName?: string; parentEntity?: string; entityType?: string }): string =>
  [r.repoName, r.filePath, Number(r.startLine), Number(r.endLine), r.entityName ?? '', r.parentEntity ?? '', r.entityType ?? ''].join('\u0000');
export const fileKey = (r: { id: string; content: string; entityName?: string; tokens: number }): string =>
  [r.id, r.content, r.entityName ?? '', Number(r.tokens)].join('\u0000');

export class ChunkOracle {
  private readonly fileMemo = new Map<string, CodeChunk[]>();
  private readonly commitMemo = new Map<string, CodeChunk[]>();
  /** Every chunk ever produced, by digest (dead-row candidates). */
  readonly ever = new Map<string, CodeChunk>();

  constructor(private readonly scratch: string, private readonly project = PROJECT) {}

  async fileChunks(repo: string, path: string, text: string): Promise<CodeChunk[]> {
    const key = `${repo}\u0000${path}\u0000${sha256(text)}`;
    const hit = this.fileMemo.get(key);
    if (hit) return hit;
    const repoDir = join(this.scratch, 'chunk-src', repo);
    const full = join(repoDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    const res = await chunkChangedFiles(repoDir, repo, this.project, { maxTokens: 500 }, { added: [path], modified: [], deleted: [] });
    rmSync(full, { force: true });
    this.fileMemo.set(key, res.chunks);
    for (const c of res.chunks) this.ever.set(chunkDigest(c), c);
    return res.chunks;
  }

  async treeChunks(repo: string, sha: string, tree: Tree): Promise<CodeChunk[]> {
    const key = `${repo}\u0000${sha}`;
    const hit = this.commitMemo.get(key);
    if (hit) return hit;
    const out: CodeChunk[] = [];
    for (const [path, text] of [...tree.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) out.push(...(await this.fileChunks(repo, path, text)));
    this.commitMemo.set(key, out);
    return out;
  }

  /** T(G) for a manifest's commits. */
  async expected(commits: Record<string, string>, trees: Map<string, Tree>): Promise<Expected> {
    const counts = new Map<string, number>();
    const byDigest = new Map<string, CodeChunk>();
    const chunks: CodeChunk[] = []; const refused: CodeChunk[] = [];
    const rangeKeys = new Set<string>(); const fileKeys = new Set<string>();
    const files = new Map<string, { repoName: string; filePath: string }>();
    for (const [repo, sha] of Object.entries(commits)) {
      const tree = trees.get(sha);
      if (!tree) throw new Error(`manifest names commit ${sha} of ${repo}, which the harness never made`);
      for (const c of await this.treeChunks(repo, sha, tree)) {
        if (isRefused(c.contextualizedContent)) { refused.push(c); continue; }
        const d = chunkDigest(c);
        counts.set(d, (counts.get(d) ?? 0) + 1);
        byDigest.set(d, c); chunks.push(c);
        rangeKeys.add(rangeKey(c)); fileKeys.add(fileKey(c));
        files.set(`${c.repoName}\u0000${c.filePath}`, { repoName: c.repoName, filePath: c.filePath });
      }
    }
    return { counts, byDigest, chunks, refused, rangeKeys, fileKeys, files: [...files.values()], size: chunks.length };
  }
}

/** Multiset difference of digests: what `expected` lacks and what it has too many of. */
export function multisetDiff(expected: Map<string, number>, actual: string[]): { missing: string[]; extra: string[] } {
  const left = new Map(expected);
  const extra: string[] = [];
  for (const d of actual) {
    const n = left.get(d) ?? 0;
    if (n > 0) left.set(d, n - 1); else extra.push(d);
  }
  const missing: string[] = [];
  for (const [d, n] of left) for (let i = 0; i < n; i++) missing.push(d);
  return { missing, extra };
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

export interface SideManifest {
  format: number;
  generation: number;
  publishedAt: string;
  main: { version: number; versionTime: string; deletedRows: number };
  side: { version: number; rows: number };
  commits: Record<string, string>;
  foldEpoch: number;
  lastFoldAt?: string;
  vectorIndex?: unknown;
  blocked?: Record<string, string[]>;
  [extra: string]: unknown;
}

export function readManifestFile(path: string): SideManifest | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as SideManifest;
}

/** temp file + fsync + rename, with the crash points in between. */
function putJsonAtomic(path: string, value: unknown, crash: (p: CrashPoint) => void): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  crash('after-temp-manifest');
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  crash('before-rename');
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// LanceDB helpers
// ---------------------------------------------------------------------------

type Lance = typeof import('@lancedb/lancedb');
let lanceModule: Lance | undefined;
export async function lance(): Promise<Lance> {
  lanceModule ??= await import('@lancedb/lancedb');
  return lanceModule;
}
let session: any;
/** A connection sharing one Session (index and metadata caches) with every
 *  other connection of the tests, as the server's stores share one. */
export async function connect(dir: string): Promise<any> {
  const l = await lance();
  session ??= new l.Session(BigInt(256 * 1024 * 1024), BigInt(64 * 1024 * 1024));
  return l.connect({ uri: dir, session } as any);
}
export const esc = (s: string): string => `'${s.replace(/'/g, "''")}'`;

export async function openTableAt(db: any, name: string, version?: number): Promise<any> {
  const t = await db.openTable(name);
  if (version !== undefined) await t.checkout(version);
  return t;
}

async function versionTime(table: any, version: number): Promise<string> {
  const v = (await table.listVersions()).find((x: { version: number }) => x.version === version);
  return (v?.timestamp ?? new Date()).toISOString();
}

/** Every row of `table` (plain objects; `vector` as number[] when selected). */
export async function allRows(table: any, select?: string[], where?: string): Promise<Array<Record<string, any>>> {
  let q = table.query();
  if (where) q = q.where(where);
  if (select) q = q.select(select);
  const rows = await q.toArray();
  return rows.map((r: any) => {
    const o: Record<string, any> = {};
    for (const k of Object.keys(r.toJSON ? r.toJSON() : r)) {
      const v = r[k];
      o[k] = k === 'vector' && v != null ? Array.from(v as ArrayLike<number>) : typeof v === 'bigint' ? Number(v) : v;
    }
    return o;
  });
}

/** The FTS and scalar indexes main and side share (vector-store.ts FTS_INDEXES
 *  and ensureScalarIndexes, same names, so readers' `hasIndex` sees them). */
export async function buildTextAndScalarIndexes(table: any): Promise<void> {
  const l = await lance();
  const fts: Array<[string, string, Record<string, unknown>]> = [
    ['contextualizedContent', 'contextualizedContent_idx', { withPosition: true }],
    ['contentSplit', 'contentSplit_idx', { withPosition: false }],
    ['entityName', 'entityName_ngram_idx', { withPosition: false, baseTokenizer: 'ngram', ngramMinLength: 3, ngramMaxLength: 3, stem: false, asciiFolding: false }],
  ];
  for (const [col, name, opts] of fts) {
    await table.createIndex(col, { config: l.Index.fts({ ...opts, removeStopWords: false } as any), name, replace: true });
  }
  for (const [col, kind] of [['repoName', 'bitmap'], ['filePath', 'btree'], ['entityName', 'btree'], ['id', 'btree'], ['contentHash', 'btree']] as const) {
    await table.createIndex(col, { config: kind === 'bitmap' ? l.Index.bitmap() : l.Index.btree() });
  }
}

// ---------------------------------------------------------------------------
// Read path: the reference merging executor and a pinned reader
// ---------------------------------------------------------------------------

/** Merge: vector by `_distance` asc, text kinds by `_score` desc
 *  (ties: main before side, then id), scan = main rows then side rows. */
export class ReferenceMergingExecutor implements TableExecutor {
  constructor(
    private readonly main: TableExecutor,
    private readonly side: TableExecutor,
    /** Mutant 5 only: a key filter applied to every result. */
    private readonly rowFilter?: (row: any) => boolean,
  ) {}

  async run(spec: QuerySpec): Promise<any[]> {
    const [m, s] = await Promise.all([this.main.run(spec), this.side.run(spec)]);
    let rows: any[];
    const tagged = [...m.map((r) => ({ r, side: 0 })), ...s.map((r) => ({ r, side: 1 }))];
    const byId = (a: any, b: any): number => a.side - b.side || (String(a.r.id) < String(b.r.id) ? -1 : String(a.r.id) > String(b.r.id) ? 1 : 0);
    if (spec.kind === 'vector') {
      rows = tagged.sort((a, b) => Number(a.r._distance) - Number(b.r._distance) || byId(a, b)).map((x) => x.r);
    } else if (spec.kind === 'scan') {
      rows = tagged.map((x) => x.r);
    } else {
      rows = tagged.sort((a, b) => Number(b.r._score) - Number(a.r._score) || byId(a, b)).map((x) => x.r);
    }
    if (this.rowFilter) rows = rows.filter(this.rowFilter);
    return spec.limit !== undefined ? rows.slice(0, spec.limit) : rows;
  }

  async runArrow(): Promise<Uint8Array> {
    throw new Error('ReferenceMergingExecutor.runArrow: not used by the side-index tests');
  }

  listIndices(): Promise<IndexInfo[]> { return this.main.listIndices(); }

  async countRows(): Promise<number> {
    const [a, b] = await Promise.all([this.main.countRows(), this.side.countRows()]);
    return a + b;
  }
}

export interface SnapshotReader {
  generation: number;
  manifest: SideManifest;
  executor: TableExecutor;
  store: VectorStore;
  close(): Promise<void>;
}

/** A reader on one manifest: `chunks@main.version` + `chunks_side@side.version`.
 *  `latest` (mutant 4) opens the latest versions instead. */
export async function openPinnedSnapshot(
  lanceDir: string, manifest: SideManifest, opts: { latest?: boolean; rowFilter?: (row: any) => boolean } = {},
): Promise<SnapshotReader> {
  const db = await connect(lanceDir);
  const main = await openTableAt(db, 'chunks', opts.latest ? undefined : manifest.main.version);
  const side = await openTableAt(db, 'chunks_side', opts.latest ? undefined : manifest.side.version);
  const executor = new ReferenceMergingExecutor(new LocalExecutor(main), new LocalExecutor(side), opts.rowFilter);
  return {
    generation: manifest.generation,
    manifest,
    executor,
    store: VectorStore.withExecutor(executor),
    close: async () => { main.close(); side.close(); db.close(); },
  };
}

/** R(G) read straight from the pinned versions (never through a system's reader). */
export async function readPinned(lanceDir: string, manifest: SideManifest): Promise<{ main: Array<Record<string, any>>; side: Array<Record<string, any>> }> {
  const db = await connect(lanceDir);
  try {
    const main = await openTableAt(db, 'chunks', manifest.main.version);
    const side = await openTableAt(db, 'chunks_side', manifest.side.version);
    const out = { main: await allRows(main, [...CHUNK_COLUMNS]), side: await allRows(side, [...CHUNK_COLUMNS]) };
    main.close(); side.close();
    return out;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// The system under test
// ---------------------------------------------------------------------------

export interface RepoInput { name: string; commit: string; chunks: CodeChunk[] }
export interface RunRequest {
  /** Every indexed repo at its head commit, with its chunk file (the reference
   *  reads these; the indexer reads the committed repos on disk). */
  repos: RepoInput[];
  fold?: 'normal' | 'heavy';
  crashAt?: CrashPoint;
}
export interface RunResult { published: boolean; generation: number }

export interface SideIndexSystem {
  readonly kind: string;
  readonly lanceDir: string;
  readonly manifestPath: string;
  /** The storage config the real search host resolves its tables through (indexer system only). */
  readonly hostConfig?: unknown;
  /** Commit `tree` as repo `name`'s new head; returns the commit id. */
  commit(name: string, tree: Tree, parent?: string): Promise<string>;
  removeRepo(name: string): Promise<void>;
  /** Flag-off index of the committed repos, then the first switch-on (G₀, 4.3). */
  init(repos: RepoInput[]): Promise<void>;
  /** One run: side run, or fold-in run when `fold` is set. Throws
   *  InjectedCrash at `crashAt` when the run reaches it. */
  run(req: RunRequest): Promise<RunResult>;
  /** Flag turned off with a manifest present: the retire run. */
  retire(repos: RepoInput[]): Promise<void>;
  /** Drop every in-memory object; reopen from disk. */
  restart(): Promise<void>;
  readManifest(): Promise<SideManifest | null>;
  /** A reader on the current published manifest. */
  openReader(): Promise<SnapshotReader>;
  close(): Promise<void>;
}

export interface SystemOptions {
  root: string;
  mutant: number;
  rng: Rng;
  /** IVF partitions of main (reference system; default 4 to 8 from rng). */
  partitions?: number;
}
export type SystemFactory = (opts: SystemOptions) => Promise<SideIndexSystem>;

/** Mutant number from SIDE_TEST_MUTANT (0 = none). */
export const envMutant = (): number => Number(process.env.SIDE_TEST_MUTANT) || 0;

// ---------------------------------------------------------------------------
// The reference system on real LanceDB tables
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
interface RepoDiff { repo: string; deadMain: Row[]; deadMainIds: Set<string>; deadSide: Row[]; add: CodeChunk[]; desired: CodeChunk[] }

export class ReferenceSideIndex implements SideIndexSystem {
  readonly kind = 'reference';
  readonly lanceDir: string;
  readonly manifestPath: string;
  private busy = false;
  private readonly partitions: number;

  constructor(private readonly root: string, private readonly mutant: number, rng: Rng, partitions?: number) {
    this.lanceDir = join(root, 'lancedb');
    this.manifestPath = join(root, MANIFEST_FILE);
    this.partitions = partitions ?? rng.range(4, 8);
    mkdirSync(root, { recursive: true });
  }

  async commit(name: string, tree: Tree, parent?: string): Promise<string> {
    return sha256(`${name}\u0000${parent ?? ''}\u0000${treeKey(tree)}`).slice(0, 40);
  }
  async removeRepo(): Promise<void> { /* the repo leaves the next run's input */ }
  async restart(): Promise<void> { /* holds nothing across calls: every call reopens from disk */ }
  async close(): Promise<void> { /* nothing held */ }
  async readManifest(): Promise<SideManifest | null> { return readManifestFile(this.manifestPath); }

  async openReader(): Promise<SnapshotReader> {
    const m = await this.readManifest();
    if (!m) throw new Error('no manifest');
    const tomb = this.mutant === 5 ? new Set<string>((m.tombKeys as string[] | undefined) ?? []) : undefined;
    return openPinnedSnapshot(this.lanceDir, m, {
      latest: this.mutant === 4,
      rowFilter: tomb && tomb.size > 0
        ? (r: any) => !tomb.has(`${r.repoName}\u0000${r.filePath}\u0000${contentHash(String(r.contextualizedContent))}`)
        : undefined,
    });
  }

  private async withRun<T>(body: () => Promise<T>): Promise<T> {
    if (this.busy) throw new RunBusyError();
    this.busy = true;
    try { return await body(); } finally { this.busy = false; }
  }

  async init(repos: RepoInput[]): Promise<void> {
    const l = await lance();
    const db = await connect(this.lanceDir);
    try {
      const rows: Row[] = [];
      const blocked: Record<string, string[]> = {};
      for (const r of repos) for (const c of r.chunks) {
        if (isRefused(c.contextualizedContent)) (blocked[r.name] ??= []).push(c.id);
        else rows.push(tableRow(c, embedText(c.contextualizedContent)));
      }
      // Flag-off index (what exists before the switch-on), then G₀ (4.3).
      const main = await db.createTable('chunks', rows, { mode: 'overwrite' });
      await buildTextAndScalarIndexes(main);
      await main.createIndex('vector', { config: l.Index.ivfFlat({ numPartitions: this.partitions }) });
      const side = await db.createEmptyTable('chunks_side', await main.schema(), { mode: 'overwrite' } as any);
      await buildTextAndScalarIndexes(side);
      // Full check of I over every repo: (id, contentHash) of main against the chunk files.
      const have = (await allRows(main, ['id', 'contentHash'])).map((r) => `${r.id}\u0000${r.contentHash}`);
      const want = new Map<string, number>();
      for (const r of rows) { const k = `${r.id}\u0000${r.contentHash}`; want.set(k, (want.get(k) ?? 0) + 1); }
      const d = multisetDiff(want, have);
      if (d.missing.length + d.extra.length > 0) throw new Error('G0 full check failed');
      const mv = await main.version(); const sv = await side.version();
      const g0: SideManifest = {
        format: 1, generation: 1, publishedAt: new Date().toISOString(),
        main: { version: mv, versionTime: await versionTime(main, mv), deletedRows: 0 },
        side: { version: sv, rows: 0 },
        commits: Object.fromEntries(repos.map((r) => [r.name, r.commit])),
        foldEpoch: 0, blocked,
      };
      putJsonAtomic(this.manifestPath, g0, () => {});
      main.close(); side.close();
    } finally {
      db.close();
    }
  }

  /** Step 1: roll both tables back to the published versions. */
  private async rollback(db: any, g: SideManifest): Promise<void> {
    for (const [name, v] of [['chunks', g.main.version], ['chunks_side', g.side.version]] as const) {
      const t = await db.openTable(name);
      const latest = await t.version();
      if (latest !== v) {
        await t.checkout(v);
        await t.restore();
      }
      t.close();
    }
    rmSync(`${this.manifestPath}.tmp`, { force: true });
  }

  async run(req: RunRequest): Promise<RunResult> {
    return this.withRun(() => this.runLocked(req));
  }

  private async runLocked(req: RunRequest): Promise<RunResult> {
    const crash = (p: CrashPoint): void => { if (req.crashAt === p) throw new InjectedCrash(p); };
    const g = await this.readManifest();
    if (!g) throw new Error('no manifest: init first');
    const l = await lance();
    const db = await connect(this.lanceDir);
    const opened: any[] = [];
    const open = async (name: string, v?: number): Promise<any> => { const t = await openTableAt(db, name, v); opened.push(t); return t; };
    try {
      await this.rollback(db, g);
      const pinnedMain = await open('chunks', g.main.version);
      const pinnedSide = await open('chunks_side', g.side.version);
      let main = await open('chunks');
      let side = await open('chunks_side');
      const desiredAll = new Map(req.repos.map((r) => [r.name, r]));

      // Fold-in, only when the side holds rows.
      let folded = false;
      if (req.fold && g.side.rows > 0) {
        writeFileSync(join(this.root, 'side_fold_attempt.json'), JSON.stringify({ startedAt: new Date().toISOString(), heavy: req.fold === 'heavy' }));
        const sideRows = await allRows(pinnedSide);
        for (let i = 0; i < sideRows.length; i += 4096) await main.add(sideRows.slice(i, i + 4096));
        crash('after-fold-add');
        await main.optimize();
        if (req.fold === 'heavy') {
          try {
            await main.createIndex('vector', { config: l.Index.ivfFlat({ numPartitions: this.partitions }), replace: true });
          } catch { /* too few rows to retrain: the old centroids stay */ }
        }
        crash('after-optimize');
        await side.delete('true');
        crash('after-side-clear');
        folded = true;
        main = await open('chunks'); side = await open('chunks_side');
      }
      const baseMain = folded ? main : pinnedMain;
      const baseSide = folded ? side : pinnedSide;

      // Scope.
      const scope = new Set<string>();
      for (const r of req.repos) if (g.commits[r.name] !== r.commit) scope.add(r.name);
      for (const name of Object.keys(g.commits)) if (!desiredAll.has(name)) scope.add(name);
      if (scope.size === 0 && !folded) return { published: false, generation: g.generation };

      // Diff per scope repo.
      const diffs: RepoDiff[] = [];
      for (const repo of scope) diffs.push(await this.diffRepo(repo, desiredAll.get(repo)?.chunks ?? [], baseMain, baseSide));

      // Embed, reusing vectors by content from both pinned tables.
      const blocked: Record<string, string[]> = { ...(g.blocked ?? {}) };
      for (const name of Object.keys(blocked)) if (scope.has(name) || !desiredAll.has(name)) delete blocked[name];
      const hashes = [...new Set(diffs.flatMap((d) => d.add.map((c) => contentHash(c.contextualizedContent))))];
      const reuse = new Map<string, number[]>();
      for (const t of [pinnedMain, pinnedSide, baseMain, baseSide]) {
        for (let i = 0; i < hashes.length; i += 500) {
          const batch = hashes.slice(i, i + 500).filter((h) => !reuse.has(h));
          if (batch.length === 0) continue;
          for (const r of await allRows(t, ['contentHash', 'vector'], `contentHash IN (${batch.map(esc).join(',')})`)) reuse.set(r.contentHash, r.vector);
        }
      }
      const addRows: Row[] = [];
      for (const d of diffs) {
        for (const c of d.add) {
          if (isRefused(c.contextualizedContent)) { (blocked[d.repo] ??= []).push(c.id); continue; }
          const h = contentHash(c.contextualizedContent);
          addRows.push(tableRow(c, reuse.get(h) ?? embedText(c.contextualizedContent)));
        }
      }

      // Writes (all invisible until publish).
      const deadMainIds = [...new Set(diffs.flatMap((d) => [...d.deadMainIds]))];
      const batches: string[][] = [];
      for (let i = 0; i < deadMainIds.length; i += 1000) batches.push(deadMainIds.slice(i, i + 1000));
      if (this.mutant === 1 && batches.length > 0) batches.pop();
      for (const b of batches) await main.delete(`id IN (${b.map(esc).join(',')})`);
      crash('after-main-delete');
      const deadSide = diffs.flatMap((d) => d.deadSide);
      if (this.mutant !== 2) {
        for (let i = 0; i < deadSide.length; i += 200) {
          await side.delete(deadSide.slice(i, i + 200).map((r) => `(id = ${esc(r.id)} AND contentHash = ${esc(r.contentHash)})`).join(' OR '));
        }
      }
      if (addRows.length > 0) await side.add(addRows);
      crash('after-side-add');
      await side.optimize({ cleanupOlderThan: this.cleanupCutoff(g) });
      crash('after-side-optimize');
      main = await open('chunks'); side = await open('chunks_side');

      const mainVersion: number = await main.version();
      const sideVersion: number = await side.version();
      const commits = { ...g.commits };
      for (const repo of scope) {
        const r = desiredAll.get(repo);
        if (r) commits[repo] = r.commit; else delete commits[repo];
      }
      const tombKeys = this.mutant === 5
        ? [...new Set([...((g.tombKeys as string[] | undefined) ?? []), ...diffs.flatMap((d) => [...d.deadMain, ...d.deadSide].map((r) => `${r.repoName}\u0000${r.filePath}\u0000${r.contentHash}`))])]
        : undefined;
      const next: SideManifest = {
        format: 1, generation: g.generation + 1, publishedAt: new Date().toISOString(),
        main: {
          version: mainVersion, versionTime: await versionTime(main, mainVersion),
          deletedRows: (folded ? 0 : g.main.deletedRows) + deadMainIds.length,
        },
        side: { version: sideVersion, rows: await side.countRows() },
        commits,
        foldEpoch: g.foldEpoch + (folded ? 1 : 0),
        lastFoldAt: folded ? new Date().toISOString() : g.lastFoldAt,
        vectorIndex: g.vectorIndex,
        blocked,
        prevVersionTimes: { main: g.main.versionTime, side: (g as any).sideVersionTime ?? g.main.versionTime },
        sideVersionTime: await versionTime(side, sideVersion),
        ...(tombKeys ? { tombKeys } : {}),
      };

      const publish = (): void => {
        putJsonAtomic(this.manifestPath, next, crash);
        crash('after-rename-before-signal');
        writeFileSync(join(this.root, 'index_generation'), JSON.stringify({ generation: next.generation }));
        writeFileSync(join(this.root, 'embed_pending.json'), JSON.stringify({ all: true }));
      };
      if (this.mutant === 3) publish();

      // Verify before publish.
      crash('inside-verify');
      const problems: string[] = [];
      for (const d of diffs) {
        const want = new Map<string, number>();
        const blockedIds = new Set(blocked[d.repo] ?? []);
        for (const c of d.desired) {
          if (isRefused(c.contextualizedContent) && blockedIds.has(c.id)) continue;
          const k = `${c.id}\u0000${chunkDigest(c)}`; want.set(k, (want.get(k) ?? 0) + 1);
        }
        const mainRows = await allRows(main, [...CHUNK_COLUMNS], `repoName = ${esc(d.repo)}`);
        const sideRows = await allRows(side, [...CHUNK_COLUMNS], `repoName = ${esc(d.repo)}`);
        const diff = multisetDiff(want, [...mainRows, ...sideRows].map((r) => `${r.id}\u0000${rowDigest(r)}`));
        if (diff.missing.length + diff.extra.length > 0) problems.push(`${d.repo}: ${diff.missing.length} missing, ${diff.extra.length} extra`);
        const sideIds = new Set(sideRows.map((r) => r.id));
        if (mainRows.some((r) => sideIds.has(r.id))) problems.push(`${d.repo}: an id is live in both tables`);
      }
      if (folded) {
        const want = new Map<string, number>();
        for (const r of req.repos) for (const c of r.chunks) {
          if (isRefused(c.contextualizedContent)) continue;
          const k = `${c.id}\u0000${contentHash(c.contextualizedContent)}`; want.set(k, (want.get(k) ?? 0) + 1);
        }
        const have = [...(await allRows(main, ['id', 'contentHash'])), ...(await allRows(side, ['id', 'contentHash']))].map((r) => `${r.id}\u0000${r.contentHash}`);
        const diff = multisetDiff(want, have);
        if (diff.missing.length + diff.extra.length > 0) problems.push(`fold full check: ${diff.missing.length} missing, ${diff.extra.length} extra`);
      }
      if (problems.length > 0) {
        if (this.mutant !== 3) await this.rollback(db, g);
        throw new Error(`side index: verify failed, not published: ${problems.slice(0, 20).join('; ')}`);
      }

      if (this.mutant !== 3) publish();
      if (folded) rmSync(join(this.root, 'side_fold_attempt.json'), { force: true });
      return { published: true, generation: next.generation };
    } finally {
      for (const t of opened) { try { t.close(); } catch { /* closed */ } }
      db.close();
    }
  }

  /** The older of the previous manifest's version times and now − retention. */
  private cleanupCutoff(g: SideManifest): Date {
    const hours = Number(process.env.CODE_SEARCH_LANCE_RETENTION_HOURS) || 1;
    const prev = g.prevVersionTimes as { main: string; side: string } | undefined;
    const times = [Date.now() - hours * 3_600_000, ...(prev ? [Date.parse(prev.main), Date.parse(prev.side)] : [0])];
    return new Date(Math.min(...times));
  }

  /** The diff of one repo. */
  private async diffRepo(repo: string, desired: CodeChunk[], main: any, side: any): Promise<RepoDiff> {
    const cols = [...CHUNK_COLUMNS, 'contentHash'];
    const mainRows = await allRows(main, cols, `repoName = ${esc(repo)}`);
    const sideRows = await allRows(side, cols, `repoName = ${esc(repo)}`);
    const want = new Map<string, CodeChunk[]>();
    for (const c of desired) { const k = `${c.id}\u0000${chunkDigest(c)}`; (want.get(k) ?? want.set(k, []).get(k)!).push(c); }
    const take = (k: string): CodeChunk | undefined => { const l = want.get(k); return l && l.length > 0 ? l.pop() : undefined; };
    const keptMain: Array<{ row: Row; chunk: CodeChunk }> = []; const deadMain: Row[] = [];
    const keptSide: Array<{ row: Row; chunk: CodeChunk }> = []; const deadSide: Row[] = [];
    for (const row of mainRows) { const c = take(`${row.id}\u0000${rowDigest(row)}`); if (c) keptMain.push({ row, chunk: c }); else deadMain.push(row); }
    for (const row of sideRows) { const c = take(`${row.id}\u0000${rowDigest(row)}`); if (c) keptSide.push({ row, chunk: c }); else deadSide.push(row); }
    const add: CodeChunk[] = [...want.values()].flat();
    // An id with a dead main row, or one that is also being added, leaves main
    // whole (main deletes go by id; no id may be live in both tables).
    const deadMainIds = new Set(deadMain.map((r) => r.id as string));
    for (const c of add) if (keptMain.some((k) => k.row.id === c.id)) deadMainIds.add(c.id);
    for (const k of keptMain) if (deadMainIds.has(k.row.id)) add.push(k.chunk);
    // Side deletes go by (id, contentHash): a kept twin of a dead row is re-added.
    const deadSideKeys = new Set(deadSide.map((r) => `${r.id}\u0000${r.contentHash}`));
    for (const k of keptSide) if (deadSideKeys.has(`${k.row.id}\u0000${k.row.contentHash}`)) add.push(k.chunk);
    return { repo, deadMain, deadMainIds, deadSide, add, desired };
  }

  async retire(repos: RepoInput[]): Promise<void> {
    await this.run({ repos, fold: 'normal' });
    const g = await this.readManifest();
    if (!g) return;
    if (g.side.rows > 0) throw new Error('retire: side not empty after the fold-in');
    const db = await connect(this.lanceDir);
    try {
      // The flag-off path reads `chunks` latest: make latest the published version.
      const t = await db.openTable('chunks');
      if ((await t.version()) !== g.main.version) { await t.checkout(g.main.version); await t.restore(); }
      t.close();
      await db.dropTable('chunks_side');
    } finally {
      db.close();
    }
    unlinkSync(this.manifestPath);
    writeFileSync(join(this.root, 'embed_pending.json'), JSON.stringify({ all: true }));
  }
}

export const referenceFactory: SystemFactory = async (o) => new ReferenceSideIndex(o.root, o.mutant, o.rng, o.partitions);

// ---------------------------------------------------------------------------
// The indexer system: the real side-index code through the real buildKB + embedChunks
// ---------------------------------------------------------------------------

/** Drives `buildKBFromPath` + `embedFromPath` on git repos with the side index
 *  on. See the binding contract at the top. */
export const indexerFactory: SystemFactory = async (o) => {
  const { execFileSync } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const kc = await import('../index.js');
  const ws = join(o.root, 'ws');
  mkdirSync(ws, { recursive: true });
  process.env.CODE_SEARCH_DATA_DIR = join(o.root, 'data');
  process.env.ANVIL_LLM_MODE = 'none';
  const stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { input } = JSON.parse(raw) as { input: string[] };
      if (input.some(isRefused)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Content blocked: keyword '${REFUSE_MARK}'` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: input.map((t) => ({ embedding: embedText(t) })) }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  const port = (stub.address() as { port: number }).port;
  const config: any = {
    embedding: { provider: 'openai-compatible', model: 'stub', dimensions: DIMS, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'stub' },
    chunking: { maxTokens: 500, contextEnrichment: 'structural' },
    retrieval: { maxChunks: 20, maxTokens: 100000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 }, reranker: 'none' },
    autoIndex: true,
  };
  const basePath = (kc as any).getKnowledgeBasePath(PROJECT) as string;
  const git = (repo: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: join(ws, repo), env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }).toString().trim();
  const hhmm = (d: Date): string => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const index = async (): Promise<void> => {
    await kc.buildKBFromPath(PROJECT, ws, { config });
    await kc.embedFromPath(PROJECT, { config });
    await kc.invalidateRetriever(PROJECT);
  };
  const withEnv = async <T>(env: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> => {
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return await body(); } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
  const sys: SideIndexSystem = {
    kind: 'indexer',
    hostConfig: config,
    lanceDir: join(basePath, 'lancedb'),
    manifestPath: join(basePath, MANIFEST_FILE),
    async commit(name, tree) {
      const dir = join(ws, name);
      const fresh = !existsSync(join(dir, '.git'));
      mkdirSync(dir, { recursive: true }); // a repo with no files yet (empty tree) has no directory to run git in
      if (!fresh) for (const f of git(name, 'ls-files').split('\n').filter(Boolean)) if (!tree.has(f)) rmSync(join(dir, f), { force: true });
      for (const [p, t] of tree) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); }
      if (fresh) git(name, 'init', '-q', '-b', 'main');
      git(name, 'add', '-A');
      git(name, 'commit', '-qm', 'change', '--allow-empty');
      return git(name, 'rev-parse', 'HEAD');
    },
    async removeRepo(name) { rmSync(join(ws, name), { recursive: true, force: true }); },
    async init() {
      await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, index);
      await withEnv({ CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000000' }, index);
    },
    async run(req) {
      // The MCP server refuses a second run while one is in progress (409, server.ts); knowledge-core has no lock of its own.
      if (running) throw new RunBusyError();
      running = true;
      try { return await runOnce(req); } finally { running = false; }
    },
    async retire() { await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, index); },
    async restart() { await kc.invalidateRetriever(PROJECT); },
    async readManifest() { return readManifestFile(sys.manifestPath); },
    async openReader() {
      const m = readManifestFile(sys.manifestPath);
      if (!m) throw new Error('no manifest');
      return openPinnedSnapshot(sys.lanceDir, m, { latest: o.mutant === 4 });
    },
    async close() {
      await kc.invalidateRetriever(PROJECT);
      stub.close();
    },
  };
  let running = false;
  const runOnce = async (req: RunRequest): Promise<RunResult> => {
      const before = readManifestFile(sys.manifestPath);
      const now = new Date();
      const heavyWindow = req.fold === 'heavy'
        ? `${hhmm(new Date(now.getTime() - 3_600_000))}-${hhmm(new Date(now.getTime() + 3_600_000))}`
        : `${hhmm(new Date(now.getTime() + 2 * 3_600_000))}-${hhmm(new Date(now.getTime() + 3 * 3_600_000))}`;
      const crashAt = req.crashAt ? (INDEXER_CRASH_POINT[req.crashAt] ?? req.crashAt) : undefined;
      (kc as any).setSideIndexCrashHook(crashAt ? (p: string) => { if (p === crashAt) throw new Error(`injected crash at ${req.crashAt}`); } : null);
      try {
        await withEnv({
          CODE_SEARCH_SIDE_INDEX: '1',
          CODE_SEARCH_FOLD_WINDOW: '',
          CODE_SEARCH_SIDE_MAX_ROWS: req.fold ? '1' : '1000000000',
          CODE_SEARCH_FOLD_HEAVY_WINDOW: heavyWindow,
          SIDE_TEST_MUTANT: o.mutant ? String(o.mutant) : undefined,
        }, index);
      } catch (err) {
        const m = /injected crash at ([a-z-]+)/.exec(err instanceof Error ? err.message : String(err));
        if (m && (CRASH_POINTS as readonly string[]).includes(m[1])) throw new InjectedCrash(m[1] as CrashPoint);
        if (/already in progress|409/.test(String(err))) throw new RunBusyError();
        throw err;
      } finally {
        (kc as any).setSideIndexCrashHook(null);
      }
      const after = readManifestFile(sys.manifestPath);
      return { published: (after?.generation ?? 0) !== (before?.generation ?? 0), generation: after?.generation ?? 0 };
  };
  return sys;
};

/** SIDE_IMPL=reference|indexer; default: indexer once its code is built. */
export function chosenFactory(): { name: string; factory: SystemFactory } {
  const here = dirname(fileURLToPath(import.meta.url));
  const s1a = existsSync(join(here, '..', 'side-index', 'side-run.js'));
  const name = process.env.SIDE_IMPL ?? (s1a ? 'indexer' : 'reference');
  if (name === 'reference') return { name, factory: referenceFactory };
  if (name === 'indexer') return { name, factory: indexerFactory };
  throw new Error(`SIDE_IMPL=${name}: expected reference or indexer`);
}

export function tempRoot(label: string): string {
  const dir = join(tmpdir(), `side-${label}-${randomBytes(5).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export class CheckFailure extends Error {
  constructor(message: string) { super(message); this.name = 'CheckFailure'; }
}
const fail = (msg: string): never => { throw new CheckFailure(msg); };

const words = (text: string): string[] => text.match(/[A-Za-z]{4,}/g) ?? [];
function phraseOf(rng: Rng, text: string): string | undefined {
  const pairs = [...text.matchAll(/([A-Za-z]{3,}) ([A-Za-z]{3,})/g)].map((m) => `${m[1]} ${m[2]}`);
  return pairs.length > 0 ? rng.pick(pairs) : undefined;
}
function randomVector(rng: Rng): number[] { return Array.from({ length: DIMS }, () => rng.next() * 2 - 1); }

/** Check 1: every read path of a snapshot returns only rows of T (and the
 *  full read-back of the snapshot is exactly T: checks 3 and 4). */
export async function checkReader(reader: SnapshotReader, exp: Expected, dead: CodeChunk[], rng: Rng, label: string): Promise<void> {
  const inT = (c: CodeChunk | Record<string, unknown>, path: string): void => {
    const d = rowDigest('contextualizedContent' in c ? chunkColumns(c as CodeChunk) as any : c);
    if (!exp.counts.has(d)) {
      const r = c as CodeChunk;
      fail(`${label}: ${path} returned a row not in T(G${reader.generation}): ${r.repoName}/${r.filePath}:${r.startLine}-${r.endLine} ${r.entityName ?? ''}`);
    }
  };
  // Full read-back through the reader: exactly T.
  const all = await reader.executor.run({ kind: 'scan', where: 'id IS NOT NULL', select: [...CHUNK_COLUMNS] });
  const diff = multisetDiff(exp.counts, all.map((r: any) => rowDigest(r)));
  if (diff.missing.length + diff.extra.length > 0) {
    const show = (d: string): string => { const c = exp.byDigest.get(d); return c ? `${c.repoName}/${c.filePath}:${c.startLine}` : d.slice(0, 12); };
    fail(`${label}: reader of G${reader.generation} differs from T: ${diff.missing.length} missing (${diff.missing.slice(0, 3).map(show).join(', ')}), ${diff.extra.length} extra`);
  }
  const s = reader.store;
  const live = exp.chunks;
  const someDead = dead.length > 0 ? rng.pick(dead) : undefined;
  const someLive = live.length > 0 ? rng.pick(live) : undefined;
  const probes = [someDead, someLive].filter((c): c is CodeChunk => c !== undefined);
  for (const k of [1, 5, 50]) {
    for (const v of [randomVector(rng), ...(someDead ? [embedText(someDead.contextualizedContent)] : [])]) {
      for (const r of await s.vectorSearch(v, { limit: k })) inT(r.chunk, `vector k=${k}`);
    }
  }
  if (someLive) for (const r of await s.vectorSearch(embedText(someLive.contextualizedContent), { limit: 5, filter: `repoName = ${esc(someLive.repoName)}` })) inT(r.chunk, 'vector filtered');
  for (const c of probes) {
    const w = words(c.content);
    if (w.length > 0) for (const r of await s.fullTextSearch(rng.pick(w), 50)) inT(r.chunk, 'fts');
    const p = phraseOf(rng, c.content);
    if (p) for (const r of await s.phraseSearch(p, 50)) inT(r.chunk, 'phrase');
  }
  const names = probes.map((c) => c.entityName).filter((n): n is string => !!n);
  if (names.length > 0) {
    for (const r of await s.searchByEntityName(names, 50)) inT(r.chunk, 'entity name');
    for (const r of await s.searchByEntitySubstring(names[0].slice(0, Math.max(3, names[0].length - 2)), 50)) inT(r.chunk, 'entity substring');
  }
  for (const r of await s.getChunksByEntity(probes.map((c) => ({ repoName: c.repoName, filePath: c.filePath, entityName: c.entityName })))) inT(r.chunk, 'getChunksByEntity');
  for (const r of await s.fileChunkRanges(probes.map((c) => ({ repoName: c.repoName, filePath: c.filePath })))) {
    if (!exp.rangeKeys.has(rangeKey(r))) fail(`${label}: fileChunkRanges returned ${r.repoName}/${r.filePath}:${r.startLine}-${r.endLine}, not in T(G${reader.generation})`);
  }
  for (const c of probes) {
    for (const r of await s.getChunksByFile(c.repoName, c.filePath)) {
      if (!exp.fileKeys.has(fileKey(r))) fail(`${label}: getChunksByFile returned ${c.repoName}/${c.filePath} ${r.id}, not in T(G${reader.generation})`);
    }
  }
  const ids = [...dead.slice(0, 5), ...live.slice(0, 5)].map((c) => c.id);
  for (const c of await s.getByIds(ids)) inT(c, 'getByIds');
}

/** Check 2: full I(G), read straight from the pinned versions. */
export async function checkInvariant(system: SideIndexSystem, g: SideManifest, exp: Expected, label: string): Promise<void> {
  const r = await readPinned(system.lanceDir, g);
  const diff = multisetDiff(exp.counts, [...r.main, ...r.side].map(rowDigest));
  if (diff.missing.length > 0 || diff.extra.length > 0) {
    const ex = diff.extra.slice(0, 3).map((d) => { const row = [...r.main, ...r.side].find((x) => rowDigest(x) === d)!; return `${row.repoName}/${row.filePath}:${row.startLine}`; });
    const mi = diff.missing.slice(0, 3).map((d) => { const c = exp.byDigest.get(d)!; return `${c.repoName}/${c.filePath}:${c.startLine}`; });
    fail(`${label}: I(G${g.generation}) fails: ${diff.missing.length} missing [${mi.join(', ')}], ${diff.extra.length} stale or duplicate [${ex.join(', ')}]`);
  }
  const sideIds = new Set(r.side.map((x) => x.id));
  const both = r.main.find((x) => sideIds.has(x.id));
  if (both) fail(`${label}: id ${both.id} is live in both tables of G${g.generation}`);
  for (const c of exp.refused) {
    if (!(g.blocked?.[c.repoName] ?? []).includes(c.id)) fail(`${label}: refused chunk ${c.repoName}/${c.filePath}:${c.startLine} not in manifest.blocked of G${g.generation}`);
  }
}

// ---------------------------------------------------------------------------
// One random history
// ---------------------------------------------------------------------------

export interface HistoryOptions {
  seed: number;
  steps: number;
  factory: SystemFactory;
  mutant?: number;
  /** Run the read-path checks after world edits too (the store is unchanged then). */
  checkEveryStep?: boolean;
}
export interface HistoryResult { seed: number; violation?: string; step?: number; ops: string[]; ms: number; runs: number }

const sameManifest = (a: SideManifest | null, b: SideManifest | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A world, its commits, the chunk oracle and a system on one temp root. */
export interface Bench {
  rng: Rng;
  root: string;
  world: World;
  commits: Commits;
  oracle: ChunkOracle;
  system: SideIndexSystem;
  /** Commit the world, then every repo at its head with its chunk file. */
  inputs(): Promise<RepoInput[]>;
  /** T(G) of a manifest. */
  expectedOf(g: SideManifest): Promise<Expected>;
  dispose(): Promise<void>;
}

export async function makeBench(seed: number, factory: SystemFactory, mutant = 0, label = 'b'): Promise<Bench> {
  const rng = makeRng(seed);
  const root = tempRoot(`${label}${seed}`);
  const oracle = new ChunkOracle(root);
  const commits = new Commits();
  const world = World.initial(rng);
  const system = await factory({ root: join(root, 'sys'), mutant, rng });
  return {
    rng, root, world, commits, oracle, system,
    async inputs() {
      await commits.sync(world, system);
      const out: RepoInput[] = [];
      for (const [name, sha] of commits.heads) out.push({ name, commit: sha, chunks: await oracle.treeChunks(name, sha, commits.trees.get(sha)!) });
      return out;
    },
    expectedOf: (g) => oracle.expected(g.commits, commits.trees),
    async dispose() {
      await system.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function runHistory(opts: HistoryOptions): Promise<HistoryResult> {
  const t0 = Date.now();
  const bench = await makeBench(opts.seed, opts.factory, opts.mutant ?? 0, 'h');
  const { rng, world, commits, oracle, system, inputs, expectedOf } = bench;
  const ops: string[] = [];
  let captured: Array<{ reader: SnapshotReader; exp: Expected }> = [];
  let armed: CrashPoint | undefined;
  let step = 0; let runs = 0;
  let published: SideManifest | null = null;

  const deadFor = (exp: Expected): CodeChunk[] => [...oracle.ever.entries()].filter(([d]) => !exp.counts.has(d)).map(([, c]) => c);

  const checkAll = async (label: string, reads: boolean): Promise<void> => {
    const g = await system.readManifest();
    if (!g) fail(`${label}: no manifest`);
    if (!sameManifest(g, published)) fail(`${label}: the manifest on disk is not the last one published (G${published?.generation} expected, G${g!.generation} found)`);
    const exp = await expectedOf(g!);
    await checkInvariant(system, g!, exp, label);
    if (!reads) return;
    const reader = await system.openReader();
    try {
      if (reader.generation !== g!.generation) fail(`${label}: reader opened G${reader.generation}, published is G${g!.generation}`);
      await checkReader(reader, exp, deadFor(exp), rng, `${label} current`);
    } finally { await reader.close(); }
    for (const c of captured) await checkReader(c.reader, c.exp, deadFor(c.exp), rng, `${label} captured G${c.reader.generation}`);
  };

  const doRun = async (fold?: 'normal' | 'heavy'): Promise<void> => {
    runs++;
    const repos = await inputs();
    const before = await system.readManifest();
    const crashAt = armed; armed = undefined;
    const scope = repos.some((r) => before!.commits[r.name] !== r.commit) || Object.keys(before!.commits).some((n) => !commits.heads.has(n));
    ops.push(`  ${fold ? `fold-in (${fold})` : 'run'}${crashAt ? ` [crash at ${crashAt}]` : ''}, scope ${scope ? 'non-empty' : 'empty'}, side rows ${before!.side.rows}`);
    let result: RunResult | undefined; let crashed: CrashPoint | undefined;
    try {
      result = await system.run({ repos, fold, crashAt });
    } catch (err) {
      if (err instanceof InjectedCrash) crashed = err.point;
      else fail(`run failed without an injected crash: ${err instanceof Error ? err.message : String(err)}`);
    }
    const after = await system.readManifest();
    if (crashed) {
      if (crashed === 'after-rename-before-signal') {
        if (after!.generation !== before!.generation + 1) fail(`crash after the rename: G${before!.generation + 1} expected published, found G${after!.generation}`);
        published = after;
      } else if (!sameManifest(after, before)) {
        fail(`crash at ${crashed} (before the rename) changed the published manifest: G${before!.generation} -> G${after!.generation}`);
      }
      ops.push(`    crashed at ${crashed}`);
      return;
    }
    const mustPublish = scope || (fold !== undefined && before!.side.rows > 0);
    if (result!.published) {
      if (after!.generation !== before!.generation + 1) fail(`run published, but the manifest went G${before!.generation} -> G${after!.generation}`);
    } else if (mustPublish) {
      fail('run with a non-empty scope (or a fold-in with side rows) published nothing');
    } else if (!sameManifest(after, before)) {
      fail('run with an empty scope changed the manifest');
    }
    published = after;
    // Converged to the model: every repo at its head, no other repo.
    const heads = Object.fromEntries(commits.heads);
    if (JSON.stringify(Object.entries(after!.commits).sort()) !== JSON.stringify(Object.entries(heads).sort())) {
      fail(`after a successful run the manifest's commits are not the repos' heads`);
    }
    if (existsSync(`${system.manifestPath}.tmp`)) fail('a stale side_manifest.json.tmp survived a successful run');
    if (fold && before!.side.rows > 0 && after!.foldEpoch !== before!.foldEpoch + 1) fail('fold-in did not advance foldEpoch');
  };

  try {
    await system.init(await inputs());
    published = await system.readManifest();
    if (!published) fail('init published no manifest (G0)');
    await checkAll('after init', true);
    for (step = 1; step <= opts.steps; step++) {
      const x = rng.next();
      let storeChanged = true;
      if (x < 0.50) {
        ops.push(`${step}: ${world.edit()}`); storeChanged = false;
      } else if (x < 0.68) {
        ops.push(`${step}: run`); await doRun();
      } else if (x < 0.77) {
        const kind = rng.chance(0.6) ? 'normal' : 'heavy';
        ops.push(`${step}: fold-in`); await doRun(kind);
      } else if (x < 0.86) {
        armed = rng.pick(CRASH_POINTS); ops.push(`${step}: arm crash at ${armed}`); storeChanged = false;
      } else if (x < 0.92) {
        ops.push(`${step}: restart`);
        for (const c of captured) await c.reader.close();
        captured = [];
        await system.restart();
      } else {
        const reader = await system.openReader();
        captured.push({ reader, exp: await expectedOf(reader.manifest) });
        if (captured.length > 3) await captured.shift()!.reader.close();
        ops.push(`${step}: capture reader G${reader.generation}`);
      }
      await checkAll(`step ${step}`, storeChanged || opts.checkEveryStep === true);
    }
    // Final run converges whatever the last steps were.
    armed = undefined;
    ops.push('final: run');
    await doRun();
    await checkAll('final', true);
    return { seed: opts.seed, ops, ms: Date.now() - t0, runs };
  } catch (err) {
    const violation = err instanceof CheckFailure ? err.message : `unexpected error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`;
    return { seed: opts.seed, violation, step, ops, ms: Date.now() - t0, runs };
  } finally {
    for (const c of captured) await c.reader.close().catch(() => {});
    await bench.dispose();
  }
}

export function formatFailure(r: HistoryResult, mutant?: number): string {
  return [
    `seed ${r.seed}${mutant ? ` (SIDE_TEST_MUTANT=${mutant})` : ''} failed at step ${r.step}: ${r.violation}`,
    `replay: SIDE_SEED=${r.seed}${mutant ? ` SIDE_TEST_MUTANT=${mutant}` : ''}`,
    'last operations:',
    ...r.ops.slice(-25),
  ].join('\n');
}

/** Runs `one` over `seeds`, `width` at a time (default SIDE_PARALLEL or 4; the
 *  indexer system shares process state, so it runs 1 at a time), and
 *  stops starting new seeds after the first violation. Returns every result
 *  that finished (the first violation, if any, first). */
export async function runSeeds(seeds: number[], one: (seed: number) => Promise<HistoryResult>, width = envInt('SIDE_PARALLEL', 4)): Promise<HistoryResult[]> {
  const results: HistoryResult[] = [];
  let next = 0; let failed = false;
  const lane = async (): Promise<void> => {
    while (!failed && next < seeds.length) {
      const r = await one(seeds[next++]);
      results.push(r);
      if (r.violation) failed = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, seeds.length) }, lane));
  return results.sort((a, b) => Number(!!b.violation) - Number(!!a.violation) || a.seed - b.seed);
}
