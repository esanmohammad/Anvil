import { rmSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { CodeChunk, ScoredChunk } from '@esankhan3/anvil-knowledge-core';
import type {
  VectorStorePort,
  FileChunkRange,
  IvfPqIndexConfig,
  VectorIndexBuildResult,
  VectorIndexState,
  VectorIndexType,
} from './storage/ports.js';
import { LocalExecutor, type TableExecutor } from './table-executor.js';
import { SearchUnavailableError } from './search-host/client.js';

/** A LanceDB store left 0-byte/truncated by a prior killed-mid-write (OOM /
 *  SIGKILL / ENOSPC). Surfaces as a lance IO / "Invalid range" / generic
 *  memory error on open or first read. Distinct from "table not found"
 *  (a normal first run), which must NOT trigger a destructive rebuild. */
function isCorruptVectorStore(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Invalid range|Generic memory error|LanceError\(IO\)|corrupt|unexpected end of file|failed to (read|open)/i.test(
    msg,
  );
}

/** IVF partitions probed per vector query. The writer calibrates it per index
 *  (vector_index.json: the knee of the recall curve on probe queries, see
 *  maintainVectorIndex) and readers apply it via setCalibratedNprobes.
 *  CODE_SEARCH_VECTOR_NPROBES overrides it — e.g. to trade recall for latency
 *  on a VM without a redeploy; DEFAULT_NPROBES applies when there is neither
 *  (no calibration yet, or one by an older method). LanceDB caps it at the
 *  partition count. No effect until the IVF index exists (ensureVectorIndex). */
const ENV_NPROBES = parseInt(process.env.CODE_SEARCH_VECTOR_NPROBES ?? '', 10) > 0
  ? parseInt(process.env.CODE_SEARCH_VECTOR_NPROBES ?? '', 10)
  : undefined;
const DEFAULT_NPROBES = 150;

/** The probe count CODE_SEARCH_VECTOR_NPROBES pins for every query, if any. */
export function pinnedNprobes(): number | undefined {
  return ENV_NPROBES;
}

/** Insert a space at camelCase / PascalCase / acronym boundaries
 *  (`parseHTTPResponse` → `parse HTTP Response`) so identifier parts become
 *  BM25 terms. snake_case needs nothing: `_` already breaks tokens. */
export function splitIdentifiers(text: string): string {
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
}

/** Words with no case boundary inside: lowercase, ALL_CAPS, Capitalized. */
const PLAIN_WORD = /\b(?:[a-z0-9_]+|[A-Z0-9_]+|[A-Z][a-z0-9_]+)\b/g;

/** The parts of a text's compound identifiers only (`return
 *  verifyExpectedBacklogCount(q)` → `verify Expected Backlog Count`). The
 *  contentSplit column holds this rather than the whole split text, so a
 *  plain word counts once — in contextualizedContent — not once per column. */
export function identifierParts(text: string): string {
  return splitIdentifiers(text.replace(PLAIN_WORD, ' ').replace(/[^A-Za-z0-9_]+/g, ' '));
}

/** The words of `text` as the full-text index tokenizes them: lowercased, split
 *  on anything that is not a letter or digit, accents folded. */
function indexWords(text: string): string[] {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

const HAS_VOWEL = /[aeiouy]/;

/** A key two inflections of one word share (`methods`/`method`,
 *  `making`/`make`, `entries`/`entry`, `running`/`run`), a light version of
 *  the English stemming the full-text index applies, so a row is not dropped
 *  for holding a word in another inflection than the query's. Used only to
 *  compare words, never shown. */
export function wordKey(word: string): string {
  let w = word;
  if (w.length > 4 && (w.endsWith('sses') || w.endsWith('ies'))) w = w.slice(0, -2);
  else if (w.length > 2 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  for (const suffix of ['ing', 'ed']) {
    if (w.endsWith(suffix) && HAS_VOWEL.test(w.slice(0, -suffix.length))) {
      w = w.slice(0, -suffix.length);
      if (/(at|bl|iz)$/.test(w)) w += 'e';
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      break;
    }
  }
  if (w.length > 3 && w.endsWith('y') && HAS_VOWEL.test(w.slice(0, -1))) w = `${w.slice(0, -1)}i`;
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

/** SHA-256 (hex) of the text a chunk is embedded from — the key embedding
 *  reuse looks vectors up by. */
export function contentHash(contextualizedContent: string): string {
  return createHash('sha256').update(contextualizedContent).digest('hex');
}

/** Columns derived from others, with the SQL that fills them in for rows
 *  written before the column existed (ensureColumns). Each SQL must match the
 *  JS that addChunks uses for new rows (`(?-u:\b)` = JS's ASCII `\b`). */
const DERIVED_COLUMNS = [
  { name: 'contentHash', valueSql: "encode(sha256(contextualizedContent), 'hex')" },
  {
    name: 'contentSplit',
    valueSql:
      "regexp_replace(regexp_replace(regexp_replace(regexp_replace(contextualizedContent, " +
      "'(?-u:\\b)(?:[a-z0-9_]+|[A-Z0-9_]+|[A-Z][a-z0-9_]+)(?-u:\\b)', ' ', 'g'), '[^A-Za-z0-9_]+', ' ', 'g'), " +
      "'([a-z0-9])([A-Z])', '${1} ${2}', 'g'), '([A-Z]+)([A-Z][a-z])', '${1} ${2}', 'g')",
  },
];

/** Full-text indexes. Each name stands for its config in ensureFtsIndex:
 *  change a config → change its name, and the next write cycle builds the new
 *  index and drops the old one. */
const FTS_INDEXES = [
  // Positions enable PhraseQuery (multi-token literal matching).
  { column: 'contextualizedContent', name: 'contextualizedContent_idx', options: { withPosition: true } },
  // Compound-identifier parts for term search; phrases stay on the original column.
  { column: 'contentSplit', name: 'contentSplit_idx', options: { withPosition: false } },
  // Lowercased trigrams of entity names, verbatim (no stemming, punctuation
  // kept): the substring tier's candidates (searchByEntitySubstring).
  {
    column: 'entityName',
    name: 'entityName_ngram_idx',
    options: {
      withPosition: false, baseTokenizer: 'ngram' as const, ngramMinLength: 3, ngramMaxLength: 3,
      stem: false, asciiFolding: false,
    },
  },
];

/** One LanceDB Session per cache budget in this process, shared by every
 *  store (and by the search host's tables): the budget then bounds the
 *  process however many stores are open (a worker holds two while it swaps
 *  in a search for a new index), and a new store starts with what the older
 *  one cached. */
type LanceSession = import('@lancedb/lancedb').Session;
const sharedSessions = new Map<string, LanceSession>();
export function sharedSession(
  lancedb: typeof import('@lancedb/lancedb'),
  budget: { indexCacheBytes: number; metadataCacheBytes: number },
): LanceSession {
  const key = `${budget.indexCacheBytes}:${budget.metadataCacheBytes}`;
  let session = sharedSessions.get(key);
  if (!session) {
    session = new lancedb.Session(BigInt(budget.indexCacheBytes), BigInt(budget.metadataCacheBytes));
    sharedSessions.set(key, session);
  }
  return session;
}

/** Why a store built by VectorStore.withExecutor refuses write-path methods. */
function executorOnlyError(): Error {
  return new Error(
    '[knowledge-core] this VectorStore reads through a query executor (VectorStore.withExecutor) and holds no LanceDB table: write-path methods need a store opened with a path.',
  );
}

/** Rethrows a search host that can't be reached or doesn't answer: a read
 *  that turned it into no rows would report "nothing found" for an outage. */
function rethrowUnavailable(err: unknown): void {
  if (err instanceof SearchUnavailableError) throw err;
}

/** What one `optimizeIndexes()` rewrote: dataset files present after and absent before. */
export interface OptimizeStats {
  rewroteFiles: number;
  rewroteBytes: number;
  totalBytes: number;
  vectorIndexBytes: number;
  /** Bytes of the rewritten files that belong to the vector index. */
  rewroteVectorIndexBytes: number;
}

/** Index directories (`_indices/<uuid>/`) holding an `auxiliary.idx` are IVF vector indexes. */
function vectorIndexDirs(files: Map<string, number>): Set<string> {
  const dirs = new Set<string>();
  for (const path of files.keys()) {
    const parts = path.split('/');
    if (parts[0] === '_indices' && parts.length >= 3 && parts[parts.length - 1] === 'auxiliary.idx') dirs.add(parts[1]);
  }
  return dirs;
}

export function optimizeStats(before: Map<string, number>, after: Map<string, number>): OptimizeStats {
  const vecDirs = vectorIndexDirs(after);
  const isVector = (path: string): boolean => {
    const parts = path.split('/');
    return parts[0] === '_indices' && vecDirs.has(parts[1]);
  };
  const stats: OptimizeStats = { rewroteFiles: 0, rewroteBytes: 0, totalBytes: 0, vectorIndexBytes: 0, rewroteVectorIndexBytes: 0 };
  for (const [path, size] of after) {
    stats.totalBytes += size;
    const vector = isVector(path);
    if (vector) stats.vectorIndexBytes += size;
    if (!before.has(path)) {
      stats.rewroteFiles++;
      stats.rewroteBytes += size;
      if (vector) stats.rewroteVectorIndexBytes += size;
    }
  }
  return stats;
}

/** LanceDB 0.27.2 compaction target: fragments below this many rows are rewritten by every optimize(). */
export const COMPACT_TARGET_ROWS = 1_048_576;

/** An upper bound of the data bytes in fragments below COMPACT_TARGET_ROWS,
 *  from `Table.stats()` (which has only row-count percentiles per fragment): at
 *  least `big` fragments hold COMPACT_TARGET_ROWS rows or more, the rest of the
 *  rows may be small. One fragment under the target (the usual case for a
 *  mid-sized index): all the data. */
export function smallFragmentBytes(st: {
  totalBytes: number; numRows: number;
  fragmentStats: { numFragments: number; lengths: { p25: number; p50: number; p75: number; p99: number; max: number } };
}, hasDeletions = false): number {
  const n = st.fragmentStats.numFragments;
  const l = st.fragmentStats.lengths;
  const T = COMPACT_TARGET_ROWS;
  // Percentile p of the sorted lengths is sorted[floor(n * p)] (LanceDB's own indexing): everything from there up is at least as long.
  const big = l.p25 >= T ? n - Math.floor(n / 4)
    : l.p50 >= T ? n - Math.floor(n / 2)
    : l.p75 >= T ? n - Math.floor((n * 3) / 4)
    : l.p99 >= T ? n - Math.floor((n * 99) / 100)
    : l.max >= T ? 1
    : 0;
  if (st.numRows <= 0) return 0;
  const small = st.totalBytes * Math.min(1, Math.max(0, st.numRows - big * T) / st.numRows);
  // Compaction also rewrites a fragment with more than 10 % deleted rows: allow for the largest one.
  const largest = hasDeletions ? st.totalBytes * Math.min(1, l.max / st.numRows) : 0;
  return Math.ceil(Math.min(st.totalBytes, small + largest));
}

export function formatOptimizeStats(s: OptimizeStats): string {
  const gb = (b: number) => (b / 1024 ** 3).toFixed(3);
  const pct = s.totalBytes > 0 ? (100 * s.rewroteBytes) / s.totalBytes : 0;
  return `optimize rewrote ${s.rewroteFiles} files, ${gb(s.rewroteBytes)} GB of ${gb(s.totalBytes)} (${pct.toFixed(1)}%); vector index files ${gb(s.vectorIndexBytes)} GB; vector index rewritten ${gb(s.rewroteVectorIndexBytes)} GB`;
}

export class VectorStore implements VectorStorePort {
  private db: any; // lancedb.Connection
  private openedTable: any; // lancedb.Table
  /** Runs the read methods' queries: a LocalExecutor on the table, or the
   *  executor given to withExecutor. */
  private executor?: TableExecutor;
  /** Built by withExecutor: reads only, no LanceDB connection. */
  private executorOnly = false;
  private dbPath: string;
  private storageOptions?: Record<string, string>;
  private cacheBudget?: { indexCacheBytes: number; metadataCacheBytes: number };
  private session?: any; // lancedb.Session built from cacheBudget
  private indexConfig?: IvfPqIndexConfig;
  private initialized: boolean = false;
  private columnsEnsured = false;
  private calibratedNprobes?: number;
  /** Names of the table's indexes (FTS_INDEXES added since are absent on
   *  tables no upgraded writer has touched yet); resolved on first search. */
  private indexNames?: Promise<Set<string>>;
  /** What the last optimizeIndexes() rewrote (null: not run, or the files could not be listed). */
  lastOptimize: OptimizeStats | null = null;
  /** Where optimizeIndexes() logs its rewrite line (default: stderr). */
  logger?: (msg: string) => void;
  /** The LanceDB table this store reads and writes: `chunks`, or the side
   *  index's `chunks_side` (side-index/). */
  private readonly tableName: string;

  /** `dbPath` is a local directory (default) or an object-store URI
   *  (`s3://bucket/prefix`). `storageOptions` carries the LanceDB/object_store
   *  S3 connection knobs (endpoint, region, path-style, …) for MinIO; omit for
   *  local. Access key/secret are read from the environment by object_store.
   *  `cacheBudget` bounds LanceDB's in-RAM index/metadata Session caches (per
   *  process, local or S3) so a memory-limited pod stays under its limit; omit ⇒
   *  LanceDB defaults (≈6 GiB / 1 GiB). LanceDB has no on-disk fragment cache,
   *  so this RAM Session is the only adapter-level caching lever (ADR §5.5).
   *  `indexConfig` (ADR §5.5, `storage.vector.lancedb.index`) enables the IVF_PQ
   *  index so an S3 query reads only probed partitions; omit ⇒ flat/exact scan. */
  constructor(
    dbPath: string,
    storageOptions?: Record<string, string>,
    cacheBudget?: { indexCacheBytes: number; metadataCacheBytes: number },
    indexConfig?: IvfPqIndexConfig,
    opts?: { tableName?: string },
  ) {
    this.dbPath = dbPath;
    this.storageOptions = storageOptions;
    this.cacheBudget = cacheBudget;
    this.indexConfig = indexConfig;
    this.tableName = opts?.tableName ?? 'chunks';
  }

  /** A store whose read methods run through `executor` (e.g. on a table
   *  another process holds) without opening LanceDB: init() does nothing and
   *  write-path methods throw. `indexConfig` sets nprobes / refineFactor as
   *  for a store opened with a path. */
  static withExecutor(executor: TableExecutor, indexConfig?: IvfPqIndexConfig): VectorStore {
    const store = new VectorStore('', undefined, undefined, indexConfig);
    store.executor = executor;
    store.executorOnly = true;
    return store;
  }

  /** The LanceDB table, for write-path methods and the writer-only reads. */
  private get table(): any {
    if (this.executorOnly) throw executorOnlyError();
    return this.openedTable;
  }

  private set table(table: any) {
    this.openedTable = table;
    this.executor = table ? new LocalExecutor(table) : undefined;
  }

  /** True when dbPath is a local filesystem path (no `scheme://`). */
  private get isLocal(): boolean {
    return !/^[a-z0-9]+:\/\//i.test(this.dbPath);
  }

  /** Options for `lancedb.connect({ uri, … })`. The object form, because the
   *  `connect(uri, options, session)` overload never passes the session on
   *  (LanceDB 0.27), which left the cache budget without effect. */
  private connectOptions(): { uri: string; storageOptions?: Record<string, string>; session?: any } {
    return {
      uri: this.dbPath,
      ...(this.storageOptions ? { storageOptions: this.storageOptions } : {}),
      ...(this.session ? { session: this.session } : {}),
    };
  }

  /** Initialize connection, create or open table.
   *
   *  `healCorrupt` (write path only): force a real read on open so a table
   *  corrupted by a prior killed-mid-write surfaces here, and if it does, drop
   *  the table and start fresh — the caller rebuilds it from the chunk files. NEVER
   *  pass this on a read/search path: a reader must not delete the index. */
  async init(opts?: { healCorrupt?: boolean }): Promise<void> {
    if (this.executorOnly) {
      if (opts?.healCorrupt) throw executorOnlyError();
      return;
    }
    let lancedb: typeof import('@lancedb/lancedb');
    try {
      lancedb = await import('@lancedb/lancedb');
    } catch {
      throw new Error(
        '@lancedb/lancedb is not installed. Install it with: npm install @lancedb/lancedb',
      );
    }
    // Bounded in-RAM Session — index + metadata caches sized from storage.cache,
    // shared across the process's stores. Used only when a budget was resolved;
    // otherwise connect() with no session uses LanceDB defaults (≈6 GiB / 1 GiB).
    // The `Session` export guards a binding too old to have it (native
    // optional dep).
    this.session =
      this.cacheBudget && lancedb.Session ? sharedSession(lancedb, this.cacheBudget) : undefined;
    this.db = await lancedb.connect(this.connectOptions());
    try {
      this.table = await this.db.openTable(this.tableName);
      // A 0-byte fragment from a killed-mid-write often opens fine but throws on
      // the first read, not at openTable — so force a read when healing.
      if (opts?.healCorrupt) await this.table.query().limit(1).toArray();
      // NOTE: the FTS index is built on the WRITE path only (embedChunks calls
      // ensureFtsIndex explicitly). A reader must NOT rebuild it — doing so here
      // rebuilt the full-text index over the whole table on every open, i.e. on
      // every query (getRetriever → init), which was the dominant serving cost.
    } catch (err) {
      if (opts?.healCorrupt && isCorruptVectorStore(err)) {
        // Store is unreadable but fully rebuildable from the chunk files: drop it
        // and reconnect to an empty dir so the embed loop recreates the table.
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[knowledge-core] vector store at ${this.dbPath} is corrupt (${msg.slice(0, 160)}); dropping and rebuilding from the chunk files.`,
        );
        this.table = undefined;
        // Local stores only: drop the corrupt dir and recreate. An object-store
        // URI (s3://) can't be rm'd here — the sole-writer daemon rebuilds it on
        // its next full index.
        if (this.isLocal) {
          try { rmSync(this.dbPath, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        this.db = await lancedb.connect(this.connectOptions());
      }
      // else: table doesn't exist yet (first run) — created on first upsert.
    }
    this.initialized = true;
  }

  /** Build each full-text index (FTS_INDEXES) that is missing or was built
   *  with an older config, after adding any derived column the table lacks.
   *  An existing current index is left alone: term (MatchQuery) queries
   *  still search rows appended since (unindexed rows are scanned), but
   *  PhraseQuery does not, and optimizeIndexes() folds them in, so a cycle's
   *  cost tracks what changed, not the corpus size. Write path only. */
  async ensureFtsIndex(): Promise<void> {
    if (!this.table) return;
    await this.ensureColumns();
    const lancedb = await import('@lancedb/lancedb');
    for (const spec of FTS_INDEXES) {
      try {
        const indexes: Array<{ name: string; indexType: string; columns: string[] }> = await this.table.listIndices();
        const fts = indexes.filter((i) => i.indexType === 'FTS' && i.columns.includes(spec.column));
        if (fts.some((i) => i.name === spec.name)) continue;
        // removeStopWords: the default drops 'to'/'if'/'in' etc., which
        // silently breaks phrases containing them — and stop words are
        // meaningful tokens in code and error strings.
        await this.table.createIndex(spec.column, {
          config: lancedb.Index.fts({ ...spec.options, removeStopWords: false }),
          name: spec.name,
          replace: true,
        });
        this.indexNames = undefined;
        // Indexes built under another name carry an older config. Drop them
        // only after the current one exists, so search never lacks an index.
        for (const old of fts) await this.table.dropIndex(old.name);
      } catch {
        // Index creation can fail on empty tables or unsupported configs — non-fatal
      }
    }
  }

  /** Add the DERIVED_COLUMNS an older writer's table lacks, computed in SQL
   *  from existing columns — a column add writes only the new column's files,
   *  never rewrites rows. Must run before this writer's first add (rows carry
   *  every column), so addChunks / upsertChunks / ensureFtsIndex call it.
   *  Write path only. */
  private async ensureColumns(): Promise<void> {
    if (!this.table || this.columnsEnsured) return;
    const schema = await this.table.schema();
    const have = new Set(schema.fields.map((f: { name: string }) => f.name));
    const missing = DERIVED_COLUMNS.filter((c) => !have.has(c.name));
    if (missing.length > 0) await this.table.addColumns(missing);
    this.columnsEnsured = true;
  }

  /** Build scalar indexes on every column that `.filter()` / `.where()` touches,
   *  so graph-expansion + filtered search do indexed lookups instead of full
   *  table scans — the dominant per-query cost at org scale (a 383k-row scan of
   *  text-heavy rows, repeated per graph-expansion batch). `bitmap` for
   *  low-cardinality equality columns (repoName, project), `btree` for
   *  high-cardinality ones (filePath, entityName, id, and contentHash for the
   *  writer's embedding-reuse lookups).
   *
   *  Write path only; idempotent (build-if-absent — a new table, e.g. after a
   *  corrupt-store heal, gets them on its first run; incremental adds are folded
   *  by {@link optimizeIndexes}).
   *  Non-fatal: a missing index just means that query falls back to a scan, so a
   *  build failure (e.g. on an empty table) degrades performance, never correctness. */
  async ensureScalarIndexes(): Promise<void> {
    if (!this.table) return;
    const wanted: Array<{ col: string; kind: 'bitmap' | 'btree' }> = [
      { col: 'repoName', kind: 'bitmap' },
      { col: 'project', kind: 'bitmap' },
      { col: 'filePath', kind: 'btree' },
      { col: 'entityName', kind: 'btree' },
      { col: 'id', kind: 'btree' },
      { col: 'contentHash', kind: 'btree' },
      { col: 'language', kind: 'bitmap' },
    ];
    try {
      await this.ensureColumns();
      const existing: Array<{ columns?: string[]; indexType?: string }> = await this.table.listIndices();
      // Only a scalar index counts: entityName also carries a trigram FTS
      // index, and skipping the btree there left new tables (and every side
      // table) without the entityName_idx that older tables have, so a side
      // run over such a main failed verification ("chunks_side lacks index").
      const indexed = new Set(existing.filter((i) => !/fts|inverted/i.test(i.indexType ?? '')).flatMap((i) => i.columns ?? []));
      const lancedb = await import('@lancedb/lancedb');
      for (const { col, kind } of wanted) {
        if (indexed.has(col)) continue; // already built; appends folded by optimizeIndexes()
        try {
          const t0 = Date.now();
          await this.table.createIndex(col, {
            config: kind === 'bitmap' ? lancedb.Index.bitmap() : lancedb.Index.btree(),
          });
          console.error(`[knowledge-core] scalar index on ${col} built in ${Date.now() - t0} ms`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[knowledge-core] scalar index on ${col} skipped: ${msg.slice(0, 160)}`);
        }
      }
    } catch {
      // listIndices unavailable — non-fatal; queries fall back to scans.
    }
  }

  /** Files of the table's dataset directory: relative path to size in bytes.
   *  null for a non-local store (`s3://`, …) or before the table exists. */
  async datasetFiles(): Promise<Map<string, number> | null> {
    if (!this.isLocal) return null;
    const root = join(this.dbPath, 'chunks.lance');
    const files = new Map<string, number>();
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          try { files.set(relative(root, full).split(sep).join('/'), (await stat(full)).size); } catch { /* removed meanwhile */ }
        }
      }
    };
    try { await walk(root); } catch { return null; }
    return files;
  }

  /** What an `optimize()` of this (main) table may write, for the fold-in
   *  disk budget: the bytes of the indexes the CURRENT version references (not
   *  the pinned pre-fold copy or retrain leftovers, which an optimize does not
   *  copy) and an upper bound of the data bytes it rewrites (fragments below the
   *  compaction target; with `hasDeletions` also the largest fragment, which
   *  compaction rewrites past 10 % deleted rows). `dir` is where to measure free
   *  space. null for a non-local store or no table. */
  async optimizeFootprint(opts: { hasDeletions?: boolean } = {}): Promise<{ dir: string; indexBytes: number; smallFragmentBytes: number } | null> {
    if (!this.table || !this.isLocal) return null;
    const files = await this.datasetFiles();
    if (!files) return null;
    const live = await this.liveIndexDirs([...files.keys()]);
    let indexBytes = 0;
    for (const [path, size] of files) {
      const [top, dir] = path.split('/');
      if (top === '_indices' && (!live || live.has(dir))) indexBytes += size;
    }
    return { dir: this.dbPath, indexBytes, smallFragmentBytes: smallFragmentBytes(await this.table.stats(), !!opts.hasDeletions) };
  }

  /** The `_indices/<uuid>` directories the current version's manifest references
   *  (its index metadata holds each index's uuid as 16 raw bytes: a directory is
   *  live when those bytes occur in the manifest file; a delta index of an
   *  optimize counts too). null when the manifest cannot be read: callers then
   *  count every directory, an upper bound. */
  private async liveIndexDirs(paths: string[]): Promise<Set<string> | null> {
    try {
      const version = BigInt(await this.table.version());
      const root = join(this.dbPath, 'chunks.lance', '_versions');
      let manifest: Buffer | null = null;
      for (const name of [`${(2n ** 64n - 1n) - version}.manifest`, `${version}.manifest`]) {
        manifest = await readFile(join(root, name)).catch(() => null);
        if (manifest) break;
      }
      if (!manifest) return null;
      const live = new Set<string>();
      for (const dir of new Set(paths.filter((p) => p.startsWith('_indices/')).map((p) => p.split('/')[1]))) {
        const hex = dir.replace(/-/g, '');
        if (!/^[0-9a-f]{32}$/i.test(hex) || manifest.includes(Buffer.from(hex, 'hex'))) live.add(dir); // not a uuid: counted
      }
      return live;
    } catch {
      return null;
    }
  }

  /** Whether any index has rows appended since it was last folded in. */
  async hasUnindexedRows(): Promise<boolean> {
    if (!this.table) return false;
    try {
      const indexes: Array<{ name: string }> = await this.table.listIndices();
      for (const { name } of indexes) {
        if (((await this.table.indexStats(name))?.numUnindexedRows ?? 0) > 0) return true;
      }
      return false;
    } catch {
      return true; // unknown → fold, as an optimize would
    }
  }

  /** Fold newly-appended rows into the existing FTS/scalar/vector indexes (and
   *  compact fragments). Run on the write path AFTER an incremental embed so the
   *  unindexed tail doesn't grow across reindexes and drag scans back in. Work is
   *  proportional to the NEW data, not the whole table. Non-fatal. */
  async optimizeIndexes(opts?: { cleanupOlderThan?: Date }): Promise<void> {
    if (!this.table) return;
    this.lastOptimize = null;
    try {
      const before = await this.datasetFiles().catch(() => null);
      // Also prune old dataset versions: Lance is MVCC and optimize() alone
      // keeps every version, so a 6h reindex cycle grows the bucket forever
      // (measured: +50-100% of dataset size per cycle; each optimize also
      // rewrites every index — several GB at 1M rows). Retention must exceed
      // the readers' refresh window (retriever TTL, default 30 s / invalidate
      // broadcast) so an in-flight reader never loses the version it has open;
      // an hour is far past it.
      const hours = Number(process.env.CODE_SEARCH_LANCE_RETENTION_HOURS) || 1;
      await this.table.optimize({ cleanupOlderThan: opts?.cleanupOlderThan ?? new Date(Date.now() - hours * 3_600_000) });
      const after = before ? await this.datasetFiles().catch(() => null) : null;
      if (before && after) {
        this.lastOptimize = optimizeStats(before, after);
        (this.logger ?? ((m: string) => console.error(`[knowledge-core] ${m}`)))(formatOptimizeStats(this.lastOptimize));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[knowledge-core] index optimize skipped: ${msg.slice(0, 160)}`);
    }
  }

  /** Build the vector-column index so vector search reads only the probed
   *  partitions instead of brute-force scanning every row — the fix for the
   *  multi-second flat-scan latency at org scale.
   *
   *  Two shapes, one write-path entry point:
   *  - Default (no `storage.vector.lancedb.index` config): **IVF_FLAT** — exact
   *    distances within each partition, no quantization recall loss; the full
   *    vectors fit local RAM. This is the local/VM production behavior.
   *  - `indexConfig` set (S3/MinIO deployments, ADR §5.5): **IVF_PQ** with the
   *    configured partitions/sub-vectors, so a query drags only probed,
   *    quantized partitions across the network.
   *
   *  WRITE PATH ONLY — a reader must never build an index (sole-writer
   *  invariant). Builds when absent; otherwise leaves the index alone unless
   *  `retrain` is set, in which case it retrains in place (same name,
   *  `replace: true` — one atomic commit, so readers pinned to the previous
   *  version keep the old index). Appends between retrains are folded into the
   *  existing centroids by optimizeIndexes(); when to retrain is decided by
   *  vector-index-maintenance.ts. Below `minRows` a flat scan is already fast
   *  and IVF training is noise, so a first build is skipped. Non-fatal: on
   *  failure (e.g. `numSubVectors` not dividing the embedding dimension) vector
   *  search keeps the previous index or the exact flat scan — degraded speed,
   *  never correctness — and the reason is logged and returned. */
  async ensureVectorIndex(opts?: { minRows?: number; retrain?: boolean }): Promise<VectorIndexBuildResult> {
    if (!this.table) return { status: 'no-table' };
    const minRows = this.indexConfig?.minRows ?? opts?.minRows ?? 10_000;
    try {
      const count = await this.table.countRows();
      const existing = await this.vectorIndexConfig();
      if (existing && !opts?.retrain) return { status: 'present' };
      if (!existing && count < minRows) return { status: 'below-min' };
      const lancedb = await import('@lancedb/lancedb');
      const indexType = this.desiredVectorIndexType();
      // Explicit partition count (LanceDB's own default is √rows) so the value
      // is known for health reporting.
      const numPartitions = this.indexConfig?.numPartitions ?? Math.max(1, Math.round(Math.sqrt(count)));
      let config;
      if (indexType === 'IVF_PQ') {
        const ivfOpts: { numPartitions: number; numSubVectors?: number } = { numPartitions };
        if (this.indexConfig?.numSubVectors) ivfOpts.numSubVectors = this.indexConfig.numSubVectors;
        config = lancedb.Index.ivfPq(ivfOpts);
      } else {
        config = lancedb.Index.ivfFlat({ numPartitions });
      }
      const started = Date.now();
      await this.table.createIndex('vector', {
        config,
        ...(existing ? { name: existing.name, replace: true } : {}),
      });
      const durationMs = Date.now() - started;
      const status = existing ? 'retrained' : 'built';
      console.error(
        `[knowledge-core] ${status} ${indexType} vector index on ${count} rows (${numPartitions} partitions, ${durationMs}ms).`,
      );
      return { status, indexType, numPartitions, rows: count, durationMs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[knowledge-core] vector index build skipped (flat scan still works): ${msg.slice(0, 200)}`);
      return { status: 'failed', error: msg.slice(0, 500) };
    }
  }

  /** The index type a build would produce under the current config. */
  desiredVectorIndexType(): VectorIndexType {
    return this.indexConfig ? 'IVF_PQ' : 'IVF_FLAT';
  }

  /** The vector-column index entry from listIndices(), if any (the FTS index is
   *  on contextualizedContent, scalar ones on their own columns). */
  private async vectorIndexConfig(): Promise<{ name: string } | null> {
    const existing: Array<{ name: string; columns?: string[] }> = await this.table.listIndices();
    return existing.find((i) => Array.isArray(i.columns) && i.columns.includes('vector')) ?? null;
  }

  /** Live vector-index state: row count plus the index's indexed/unindexed
   *  split (rows appended since the last optimize() are unindexed and served by
   *  brute-force scan). Null when there is no table. */
  async vectorIndexState(): Promise<VectorIndexState | null> {
    if (!this.table) return null;
    const rowCount: number = await this.table.countRows();
    const existing = await this.vectorIndexConfig();
    if (!existing) return { rowCount, index: null };
    const stats = await this.table.indexStats(existing.name);
    return {
      rowCount,
      index: {
        name: existing.name,
        indexType: stats?.indexType ?? 'unknown',
        numIndexedRows: stats?.numIndexedRows ?? 0,
        numUnindexedRows: stats?.numUnindexedRows ?? 0,
      },
    };
  }

  /** Insert or replace chunks with embeddings */
  async upsertChunks(chunks: Array<CodeChunk & { embedding: number[] }>): Promise<void> {
    // Map chunks to flat row objects for LanceDB
    const rows = chunks.map(chunkToRow);

    if (!this.table) {
      this.table = await this.db.createTable(this.tableName, rows, { mode: 'overwrite' });
    } else {
      await this.ensureColumns();
      // Replace rows with the given ids, keep everything else.
      await this.deleteChunksByIds(rows.map((r) => r.id));
      await this.table.add(rows);
    }
    await this.ensureFtsIndex();
  }

  /** Semantic vector search */
  async vectorSearch(
    queryEmbedding: number[],
    opts?: {
      limit?: number;
      filter?: string;
      /** Probe count for this query only (calibration). */
      nprobes?: number;
    },
  ): Promise<ScoredChunk[]> {
    if (!this.executor) return [];
    // nprobes = IVF partitions scanned per query (no-op on a flat/un-indexed
    // table). Higher = better recall, more work. Precedence: this call's
    // value, `indexConfig` (IVF_PQ / S3 deployments), the env override, the
    // writer-calibrated value, the default.
    // refineFactor (IVF_PQ only) re-ranks the top nprobes·refine candidates
    // with exact distance against the retained raw vectors (ADR §5.5).
    const results = await this.executor.run({
      kind: 'vector',
      vector: Float32Array.from(queryEmbedding),
      select: [...CHUNK_COLUMNS, '_distance'],
      limit: opts?.limit ?? 20,
      nprobes: opts?.nprobes ?? this.indexConfig?.nprobes ?? ENV_NPROBES ?? this.calibratedNprobes ?? DEFAULT_NPROBES,
      refineFactor: this.indexConfig?.refineFactor,
      where: opts?.filter,
    });
    return results.map((r: any) => ({
      chunk: rowToChunk(r),
      score: r._distance != null ? 1 / (1 + r._distance) : 0.5,
      source: 'vector' as const,
    }));
  }

  /** Approximate (IVF_PQ, index-backed) nearest-neighbor ids — applies the
   *  configured nprobes/refineFactor via vectorSearch. Used by the recall gate. */
  async vectorSearchIds(queryEmbedding: number[], k: number, nprobes?: number): Promise<string[]> {
    const results = await this.vectorSearch(queryEmbedding, { limit: k, nprobes });
    return results.map((s) => s.chunk.id);
  }

  /** EXACT nearest-neighbor ids via `bypassVectorIndex()` — forces a flat scan
   *  on the same table, ignoring the IVF_PQ index. This is the ground-truth
   *  baseline the P1d recall gate compares the approximate search against. */
  async vectorSearchExactIds(queryEmbedding: number[], k: number): Promise<string[]> {
    if (!this.table) return [];
    const rows = await this.table.search(queryEmbedding).bypassVectorIndex().limit(k).toArray();
    return rows.map((r: any) => r.id as string);
  }

  /** Full-text BM25 search (LanceDB built-in FTS) */
  async fullTextSearch(queryText: string, limit: number = 20, filter?: string): Promise<ScoredChunk[]> {
    if (!this.executor) return [];
    try {
      // FTS rows carry `_score` on this binding (0.27.x); `_relevance_score`
      // is the legacy field name — reading only that flattened every BM25
      // score to the 0.5 fallback.
      const score = (r: any): number => r._score ?? r._relevance_score ?? 0.5;
      // Words containing '_' are already split into terms on the original
      // column; sending them to the split column too would count them again
      // for camelCase spellings of the same words (TRIGGER_TO_WEB_TYPE vs
      // triggerToWebType) and outrank the definition.
      const splitQuery = splitIdentifiers(queryText.replace(/[A-Za-z0-9]*_[A-Za-z0-9_]*/g, ' '));
      const useSplit = /[A-Za-z0-9]/.test(splitQuery) && (await this.hasIndex('contentSplit_idx'));
      // `where`: the same repo filter as vectorSearch — without it, BM25
      // results leak across repos even when the caller scoped to specific repos.
      const original = this.executor.run({
        kind: 'fts', text: queryText, column: 'contextualizedContent', select: FTS_COLUMNS, limit, where: filter,
      });
      let results: Array<{ row: any; score: number }>;
      if (useSplit) {
        // Original tokens on the original column, identifier parts on the
        // split column; a row's score is the sum. An exact identifier keeps
        // its rare full token, and "expected backlog count" also reaches
        // `verifyExpectedBacklogCount`. Two searches, not one BooleanQuery:
        // that cost ~1.5× their sum at 1M rows. A single identifier matches
        // by parts only where all of them occur — `getUserById` reaches
        // `getUserByIdOrThrow`, not every row with a `get…` and an `…Id`.
        const single = !/\s/.test(queryText.trim());
        // LanceDB ignores the AND of that match on an index built across
        // several runs (one table: 7 rows for a two-part identifier, 1 true),
        // so every part is required here: rows lacking one are dropped. A part
        // a row does not hold word for word is decided by the index itself (a
        // MatchQuery of that part on those rows), so its stemming (connection
        // ~ connect) applies, not ours. The query is unchanged unless a row was
        // dropped from a full page; then it is repeated with more rows, so the
        // true rows that ranked below the leaked ones are found, and cut to `limit`.
        const parts = single ? [...new Set(indexWords(splitQuery))] : [];
        const strict = parts.length > 1;
        const matchRows = (n: number): Promise<any[]> => this.executor!.run({
          kind: 'match', text: splitQuery, column: 'contentSplit', and: single, select: FTS_COLUMNS, limit: n, where: filter,
        });
        let partCheckWarned = false;
        const holdingAll = async (rows: any[]): Promise<any[]> => {
          // A part the row holds literally is held as the index sees it (same
          // tokenizer, same stem on both sides): only a part it lacks
          // literally goes to the index, one query per part on those rows.
          const literal = rows.map((r) => new Set(indexWords(identifierParts(String(r.contextualizedContent ?? '')))));
          const lacking = parts.map((part) => rows.filter((_, i) => !literal[i].has(part)));
          const holders = await Promise.all(lacking.map(async (rs, k) => {
            if (rs.length === 0) return new Set<string>();
            const where = `id IN (${rs.map((r) => `'${String(r.id).replace(/'/g, "''")}'`).join(',')})`;
            try {
              const hits = await this.executor!.run({ kind: 'match', text: parts[k], column: 'contentSplit', select: ['id', '_score'], limit: rs.length, where });
              return new Set<string>(hits.map((r: any) => r.id));
            } catch (err) {
              rethrowUnavailable(err);
              // Fall back to the unchecked behaviour for these rows: held.
              if (!partCheckWarned) { partCheckWarned = true; console.error(`[knowledge-core] keyword AND check skipped for a part: ${(err instanceof Error ? err.message : String(err)).slice(0, 160)}`); }
              return new Set<string>(rs.map((r: any) => r.id));
            }
          }));
          return rows.filter((r, i) => parts.every((_, k) => literal[i].has(parts[k]) || holders[k].has(r.id)));
        };
        const [a, b] = await Promise.all([
          original,
          (async (): Promise<any[]> => {
            let rows = await matchRows(limit);
            if (!strict) return rows;
            let kept = await holdingAll(rows);
            if (kept.length < rows.length && rows.length >= limit) {
              rows = await matchRows(limit * SPLIT_OVERFETCH);
              kept = await holdingAll(rows);
            }
            return kept.slice(0, limit);
          })(),
        ]);
        const byId = new Map<string, { row: any; score: number }>();
        for (const r of [...a, ...b]) {
          const hit = byId.get(r.id);
          if (hit) hit.score += score(r);
          else byId.set(r.id, { row: r, score: score(r) });
        }
        results = [...byId.values()].sort((x, y) => y.score - x.score).slice(0, limit);
      } else {
        results = (await original).map((r: any) => ({ row: r, score: score(r) }));
      }
      return results.map(({ row, score: s }) => ({
        chunk: rowToChunk(row),
        score: s,
        source: 'bm25' as const,
      }));
    } catch (err) {
      rethrowUnavailable(err);
      // FTS index may not exist
      return [];
    }
  }

  /** Use the writer-calibrated probe count (vector_index.json) for queries. */
  setCalibratedNprobes(nprobes: number | undefined): void {
    this.calibratedNprobes = nprobes && nprobes > 0 ? nprobes : undefined;
  }

  private async hasIndex(name: string): Promise<boolean> {
    this.indexNames ??= (async () => {
      const indexes = await this.executor!.listIndices();
      return new Set(indexes.map((i) => i.name));
    })().catch((err) => {
      if (!(err instanceof SearchUnavailableError)) return new Set<string>();
      // No answer from the search host says nothing about the table's
      // indexes: ask again on the next search.
      this.indexNames = undefined;
      throw err;
    });
    return (await this.indexNames).has(name);
  }

  /** Exact-symbol lookup: chunks whose entityName equals one of `names`.
   *  BTREE-indexed equality (see ensureScalarIndexes) — a definition becomes a
   *  retrieval candidate even when vector and BM25 both rank it outside their
   *  top-50 (the literal-recall gap vs trigram engines). */
  async searchByEntityName(names: string[], limit: number = 20, filter?: string): Promise<ScoredChunk[]> {
    if (!this.executor || names.length === 0) return [];
    const esc = (s: string) => s.replace(/'/g, "''");
    const nameCond = `entityName IN (${names.map((n) => `'${esc(n)}'`).join(',')})`;
    const where = filter ? `(${nameCond}) AND (${filter})` : nameCond;
    try {
      const results = await this.executor.run({ kind: 'scan', where, select: CHUNK_COLUMNS, limit });
      return results.map((r: any) => ({
        chunk: rowToChunk(r),
        score: 1,
        source: 'exact' as const,
      }));
    } catch (err) {
      rethrowUnavailable(err);
      return [];
    }
  }

  /** Substring symbol lookup: chunks whose entityName CONTAINS the query,
   *  case-insensitively — the Zoekt-style partial-identifier tier
   *  (`SearchResponse` finds `CompanySearchResponse`). Candidates come from
   *  the entity-name trigram index (rows holding every trigram of the query,
   *  shorter names first), kept if they contain the query; a table without
   *  that index yet, or a query under 3 chars, scans with ILIKE instead —
   *  ~140ms at 1.15M rows, the slowest search tier before the index. Results
   *  ranked exact > prefix > infix, then shorter names (tighter match) first. */
  async searchByEntitySubstring(query: string, limit: number = 20, filter?: string): Promise<ScoredChunk[]> {
    if (!this.executor || query.length === 0) return [];
    const q = query.toLowerCase();
    try {
      // Over-fetch so the JS ranking below sees enough candidates to prefer
      // exact/prefix matches over incidental infix hits.
      let rows: any[];
      if (query.length >= 3 && (await this.hasIndex('entityName_ngram_idx'))) {
        rows = (await this.executor.run({
          kind: 'match', text: query, column: 'entityName', and: true, select: FTS_COLUMNS, limit: limit * 4, where: filter,
        })).filter((r: any) => (r.entityName ?? '').toLowerCase().includes(q));
      } else {
        const esc = query.replace(/'/g, "''").replace(/([%_\\])/g, '\\$1');
        const cond = `entityName ILIKE '%${esc}%'`;
        rows = await this.executor.run({
          kind: 'scan', where: filter ? `(${cond}) AND (${filter})` : cond, select: CHUNK_COLUMNS, limit: limit * 4,
        });
      }
      const rank = (name: string): number => {
        const n = name.replace(/\$\d+$/, '').toLowerCase();
        if (n === q) return 0;
        if (n.startsWith(q) || n.endsWith(q)) return 1;
        return 2;
      };
      return rows
        .map((r: any) => ({ row: r, r: rank(r.entityName ?? ''), len: (r.entityName ?? '').length }))
        .sort((a: any, b: any) => a.r - b.r || a.len - b.len)
        .slice(0, limit)
        .map(({ row, r }: any) => ({
          chunk: rowToChunk(row),
          score: 1 - r * 0.2,
          source: 'exact' as const,
        }));
    } catch (err) {
      rethrowUnavailable(err);
      return [];
    }
  }

  /** Exact-phrase search over the code text (tantivy PhraseQuery) — multi-token
   *  literals (error strings, exact statements) match as an adjacent phrase
   *  instead of a bag of tokens. Requires the FTS index built withPosition;
   *  until the next reindex provides that, this returns [] (non-fatal). Sees
   *  only indexed rows until optimizeIndexes() (unindexed-reads.test.ts). */
  async phraseSearch(queryText: string, limit: number = 20, filter?: string): Promise<ScoredChunk[]> {
    if (!this.executor) return [];
    try {
      const results = await this.executor.run({
        kind: 'phrase', text: queryText, column: 'contextualizedContent', select: FTS_COLUMNS, limit, where: filter,
      });
      return results.map((r: any) => ({
        chunk: rowToChunk(r),
        score: r._score ?? r._relevance_score ?? 0.5,
        source: 'phrase' as const,
      }));
    } catch (err) {
      rethrowUnavailable(err);
      // PhraseQuery unavailable (old binding) or index lacks positions — no-op.
      return [];
    }
  }

  /** Get specific chunks by their IDs */
  async getByIds(ids: string[]): Promise<CodeChunk[]> {
    if (!this.executor || ids.length === 0) return [];
    const filter = ids.map((id) => `id = '${id.replace(/'/g, "''")}'`).join(' OR ');
    try {
      // With the scalar index on `id` this is an indexed lookup, not a scan.
      const results = await this.executor.run({ kind: 'scan', where: filter, select: CHUNK_COLUMNS });
      return results.map((r: any) => rowToChunk(r));
    } catch (err) {
      rethrowUnavailable(err);
      return [];
    }
  }

  /** Look up chunks by repo + file + entity name — for direct AST graph expansion.
   *  Returns ScoredChunks with a fixed graph-expansion score. */
  async getChunksByEntity(
    lookups: Array<{ repoName: string; filePath: string; entityName?: string }>,
    filter?: string,
  ): Promise<ScoredChunk[]> {
    const executor = this.executor;
    if (!executor || lookups.length === 0) return [];
    const esc = (s: string) => s.replace(/'/g, "''");
    const conditions = lookups.map((l) => {
      const base = `repoName = '${esc(l.repoName)}' AND filePath = '${esc(l.filePath)}'`;
      if (!l.entityName) return `(${base})`;
      // `Class.member` (graph node ids) → that class's member chunk.
      const dot = l.entityName.lastIndexOf('.');
      const member = dot > 0
        ? ` OR (entityName = '${esc(l.entityName.slice(dot + 1))}' AND parentEntity = '${esc(l.entityName.slice(0, dot))}')`
        : '';
      return `(${base} AND (entityName = '${esc(l.entityName)}'${member}))`;
    });
    try {
      // Split into batches (avoid overly long filter strings) and run them
      // CONCURRENTLY — each is an independent indexed lookup (see
      // ensureScalarIndexes), so overlapping them collapses the graph-expansion
      // phase from sum-of-batches to slowest-batch latency.
      const batchSize = 20;
      const batches: string[] = [];
      for (let i = 0; i < conditions.length; i += batchSize) {
        batches.push(conditions.slice(i, i + batchSize).join(' OR '));
      }
      const perBatch = await Promise.all(
        // The scalar indexes on repoName/filePath/entityName make each an
        // indexed lookup.
        batches.map((batch) => executor.run({ kind: 'scan', where: filter ? `(${batch}) AND (${filter})` : batch, select: CHUNK_COLUMNS, limit: batchSize * 2 })),
      );
      return perBatch.flat().map((r: any) => ({
        chunk: rowToChunk(r),
        score: 0.75,
        source: 'graph' as const,
      }));
    } catch (err) {
      rethrowUnavailable(err);
      return [];
    }
  }

  /** Range and symbol of every chunk of the given files. Exact (repo, path)
   *  pairs only: the SQL IN-lists over-select, the pairs are kept in JS. */
  async fileChunkRanges(files: Array<{ repoName: string; filePath: string }>): Promise<FileChunkRange[]> {
    const executor = this.executor;
    if (!executor || files.length === 0) return [];
    const esc = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const pairs = new Map<string, { repoName: string; filePath: string }>();
    for (const f of files) pairs.set(`${f.repoName}\u0000${f.filePath}`, f);
    const unique = [...pairs.values()];
    const select = ['repoName', 'filePath', 'startLine', 'endLine', 'entityName', 'parentEntity', 'entityType'];
    const out: FileChunkRange[] = [];
    try {
      for (let i = 0; i < unique.length; i += 100) {
        const batch = unique.slice(i, i + 100);
        const repos = [...new Set(batch.map((f) => f.repoName))].map(esc).join(',');
        const paths = [...new Set(batch.map((f) => f.filePath))].map(esc).join(',');
        const rows = await executor.run({ kind: 'scan', where: `repoName IN (${repos}) AND filePath IN (${paths})`, select });
        const wanted = new Set(batch.map((f) => `${f.repoName}\u0000${f.filePath}`));
        for (const r of rows) {
          if (!wanted.has(`${r.repoName}\u0000${r.filePath}`)) continue;
          out.push({
            repoName: r.repoName,
            filePath: r.filePath,
            startLine: r.startLine,
            endLine: r.endLine,
            entityName: r.entityName ?? '',
            parentEntity: r.parentEntity ?? '',
            entityType: r.entityType ?? '',
          });
        }
      }
    } catch (err) {
      rethrowUnavailable(err);
      throw err;
    }
    return out;
  }

  /** Get all chunks for a specific file in a repo (for incremental comparison) */
  async getChunksByFile(
    repoName: string,
    filePath: string,
  ): Promise<Array<{ id: string; content: string; entityName: string; tokens: number }>> {
    if (!this.executor) return [];
    const esc = (s: string) => s.replace(/'/g, "''");
    try {
      const results = await this.executor.run({
        kind: 'scan', where: `repoName = '${esc(repoName)}' AND filePath = '${esc(filePath)}'`, select: CHUNK_COLUMNS,
      });
      return results.map((r: any) => ({
        id: r.id,
        content: r.content,
        entityName: r.entityName || '',
        tokens: r.tokens || 0,
      }));
    } catch (err) {
      rethrowUnavailable(err);
      return [];
    }
  }

  /** Delete specific chunks by their IDs (for surgical updates) */
  async deleteChunksByIds(ids: string[]): Promise<void> {
    if (!this.table || ids.length === 0) return;
    // Batched IN-lists: each delete is one table commit, so the batch bounds
    // both the filter length and the commit count (a full id sweep can be
    // hundreds of thousands of ids).
    const batchSize = 1000;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const filter = `id IN (${batch.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ')})`;
      try {
        await this.table.delete(filter);
      } catch { /* ok if chunk doesn't exist */ }
    }
  }

  /** Get all chunk IDs for a project (for incremental diff) */
  /** Ids of the project's rows — of `repoNames` only, when given. */
  async getChunkIds(project: string, repoNames?: string[]): Promise<string[]> {
    if (!this.table) return [];
    const esc = (s: string) => s.replace(/'/g, "''");
    const base = `project = '${esc(project)}'`;
    // repoName is bitmap-indexed; batches keep each IN-list short.
    const filters = repoNames
      ? Array.from({ length: Math.ceil(repoNames.length / 200) }, (_, i) =>
          `${base} AND repoName IN (${repoNames.slice(i * 200, i * 200 + 200).map((n) => `'${esc(n)}'`).join(', ')})`)
      : [base];
    try {
      const ids: string[] = [];
      for (const where of filters) {
        for (const r of await this.table.query().where(where).select(['id']).toArray()) ids.push(r.id as string);
      }
      return ids;
    } catch {
      return [];
    }
  }

  /** Delete every row of `repoNames` (repos dropped from the index). */
  async deleteRepoRows(project: string, repoNames: string[]): Promise<void> {
    if (!this.table || repoNames.length === 0) return;
    const esc = (s: string) => s.replace(/'/g, "''");
    for (let i = 0; i < repoNames.length; i += 200) {
      const names = repoNames.slice(i, i + 200).map((n) => `'${esc(n)}'`).join(', ');
      await this.table.delete(`project = '${esc(project)}' AND repoName IN (${names})`);
    }
  }

  /** Get index statistics */
  async getStats(): Promise<{ rowCount: number } | null> {
    if (!this.executor) return null;
    try {
      const count = await this.executor.countRows();
      return { rowCount: count };
    } catch {
      return null;
    }
  }

  /** Check if the store has data */
  async hasData(): Promise<boolean> {
    const stats = await this.getStats();
    return (stats?.rowCount ?? 0) > 0;
  }

  /** Delete chunks for specific files within a repo (for incremental re-indexing) */
  async deleteFileChunks(project: string, repoName: string, filePaths: string[]): Promise<void> {
    if (!this.table || filePaths.length === 0) return;
    try {
      await this.table.delete(fileRowsFilter(project, repoName, filePaths));
    } catch {
      /* ok if empty */
    }
  }

  /** (id, contentHash) of every row of the given files. Write path only. */
  async getFileRowHashes(project: string, repoName: string, filePaths: string[]): Promise<Array<{ id: string; contentHash: string }>> {
    if (!this.table || filePaths.length === 0) return [];
    await this.ensureColumns();
    const rows = await this.table.query()
      .where(fileRowsFilter(project, repoName, filePaths))
      .select(['id', 'contentHash'])
      .toArray();
    return rows.map((r: any) => ({ id: r.id, contentHash: r.contentHash }));
  }

  /** A vector for each of `hashes` that some row's contentHash equals — the
   *  embedding of that exact text, for reuse instead of a provider call.
   *  BTREE-indexed (ensureScalarIndexes). Write path only. */
  async getVectorsByContentHash(hashes: string[]): Promise<Map<string, number[]>> {
    const found = new Map<string, number[]>();
    if (!this.table || hashes.length === 0) return found;
    await this.ensureColumns();
    const batchSize = 1000;
    for (let i = 0; i < hashes.length; i += batchSize) {
      const batch = hashes.slice(i, i + batchSize).filter((h) => /^[0-9a-f]{64}$/.test(h));
      if (batch.length === 0) continue;
      const rows = await this.table.query()
        .where(`contentHash IN (${batch.map((h) => `'${h}'`).join(', ')})`)
        .select(['contentHash', 'vector'])
        .toArray();
      for (const r of rows) if (!found.has(r.contentHash)) found.set(r.contentHash, Array.from(r.vector as ArrayLike<number>));
    }
    return found;
  }

  /** Delete exactly these rows — each matched on id AND contentHash, so a new
   *  row that took over an id (chunk ids are position-keyed) survives. */
  async deleteRows(rows: Array<{ id: string; contentHash: string }>): Promise<void> {
    if (!this.table || rows.length === 0) return;
    const esc = (s: string) => s.replace(/'/g, "''");
    // Each pair is two conditions; Lance rejects a filter with more than 500.
    const batchSize = 200;
    for (let i = 0; i < rows.length; i += batchSize) {
      const filter = rows.slice(i, i + batchSize)
        .map((r) => `(id = '${esc(r.id)}' AND contentHash = '${esc(r.contentHash)}')`)
        .join(' OR ');
      await this.table.delete(filter);
    }
  }

  /** The LanceDB table itself, for the side index's write path (versions,
   *  checkout/restore, deletes whose errors must surface). Write path only;
   *  undefined until the table exists. */
  rawTable(): any {
    return this.table;
  }

  /** A new handle on this store's table, checked out at `version`: a fixed
   *  snapshot later writes don't change. Write path only. */
  async openTableAt(version: number): Promise<any> {
    if (this.executorOnly) throw executorOnlyError();
    const t = await this.db.openTable(this.tableName);
    await t.checkout(version);
    return t;
  }

  /** Create this store's table empty with `schema` (an existing one is
   *  replaced). Write path only. */
  async createEmptyTable(schema: unknown): Promise<void> {
    if (this.executorOnly) throw executorOnlyError();
    this.table = await this.db.createEmptyTable(this.tableName, schema, { mode: 'overwrite' });
    this.indexNames = undefined;
    this.columnsEnsured = false;
  }

  /** Drop this store's table if it exists. Write path only. */
  async dropTable(): Promise<void> {
    if (this.executorOnly) throw executorOnlyError();
    if ((await this.db.tableNames()).includes(this.tableName)) await this.db.dropTable(this.tableName);
    this.table = undefined;
  }

  /** Add chunks without deleting existing project data (for incremental updates).
   *  Pass { skipIndex: true } to skip the ensureFtsIndex() check; the caller
   *  must then call it once after the final batch. */
  async addChunks(chunks: Array<CodeChunk & { embedding: number[] }>, opts?: { skipIndex?: boolean }): Promise<void> {
    if (chunks.length === 0) return;
    const rows = chunks.map(chunkToRow);

    if (!this.table) {
      this.table = await this.db.createTable(this.tableName, rows, { mode: 'overwrite' });
    } else {
      await this.ensureColumns();
      await this.table.add(rows);
    }
    if (!opts?.skipIndex) {
      await this.ensureFtsIndex();
    }
  }
}

/** ADR §3 canonical name for the default LanceDB-backed `VectorStorePort`
 *  adapter. Alias for now; a later phase renames the class outright. */
export { VectorStore as LanceVectorStore };

/** Predicate for every row of the given files of one repo. */
function fileRowsFilter(project: string, repoName: string, filePaths: string[]): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  const files = filePaths.map((f) => `'${esc(f)}'`).join(', ');
  return `project = '${esc(project)}' AND repoName = '${esc(repoName)}' AND filePath IN (${files})`;
}

/** The row LanceDB stores for an embedded chunk (`vector` = its embedding). */
export function chunkToRow(c: CodeChunk & { embedding: number[] }) {
  return {
    id: c.id,
    vector: c.embedding, // LanceDB uses 'vector' field for embeddings
    content: c.content,
    contextualizedContent: c.contextualizedContent,
    contentSplit: identifierParts(c.contextualizedContent),
    contentHash: contentHash(c.contextualizedContent),
    contextPrefix: c.contextPrefix,
    filePath: c.filePath,
    repoName: c.repoName,
    project: c.project,
    entityType: c.entityType,
    entityName: c.entityName ?? '',
    parentEntity: c.parentEntity ?? '',
    language: c.language,
    startLine: c.startLine,
    endLine: c.endLine,
    tokens: c.tokens,
  };
}

/** The columns rowToChunk reads: what a search fetches — not the vector or
 *  the derived columns (5–11% of a query's CPU at 1M rows). */
export const CHUNK_COLUMNS = [
  'id', 'filePath', 'repoName', 'project', 'startLine', 'endLine', 'content', 'contextPrefix',
  'contextualizedContent', 'language', 'entityType', 'entityName', 'parentEntity', 'tokens',
];
/** Full-text searches name their score column too (omitting it is deprecated). */
const FTS_COLUMNS = [...CHUNK_COLUMNS, '_score'];
/** fullTextSearch repeats the contentSplit match with this many times `limit`
 *  when it dropped rows that lack a part of a multi-part identifier. */
const SPLIT_OVERFETCH = 4;

export function rowToChunk(row: any): CodeChunk {
  return {
    id: row.id,
    filePath: row.filePath,
    repoName: row.repoName,
    project: row.project,
    startLine: row.startLine,
    endLine: row.endLine,
    content: row.content,
    contextPrefix: row.contextPrefix,
    contextualizedContent: row.contextualizedContent,
    language: row.language,
    entityType: row.entityType,
    entityName: row.entityName || undefined,
    parentEntity: row.parentEntity || undefined,
    tokens: row.tokens,
    imports: [],
    exports: [],
  };
}
