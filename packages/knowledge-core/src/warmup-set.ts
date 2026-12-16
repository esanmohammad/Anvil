/**
 * Warm-up set for the search host's swap: 400 query specs of the
 * kinds the retriever sends, sampled from the index's own chunks, stored as the
 * `warmup_set.json` blob. The host runs them on a new table version before it
 * swaps to it, so the swap does not hand readers cold caches.
 *
 * Never user queries, and never `calibration_queries.json`: every entry comes
 * from a sampled chunk, and vector entries carry that chunk's stored vector,
 * so no embedding call is made at warm time.
 */

import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { QuerySpec } from './table-executor.js';
import type { BlobStorePort, StorageBundle } from './storage/index.js';
import { pinnedNprobes, type VectorStore } from './vector-store.js';
import { readVectorIndexHealth } from './vector-index-maintenance.js';

export const WARMUP_SET_KEY = 'warmup_set.json';

/** Entries by kind: 400 in all. */
export const WARMUP_COUNTS = { vector: 200, vectorRepo: 50, term: 100, phrase: 50 } as const;
const TOTAL = WARMUP_COUNTS.vector + WARMUP_COUNTS.vectorRepo + WARMUP_COUNTS.term + WARMUP_COUNTS.phrase;

/** The columns VectorStore's searches select (vector-store.ts CHUNK_COLUMNS and
 *  FTS_COLUMNS, not exported there); the warm-swap test checks they still agree. */
export const WARMUP_CHUNK_COLUMNS = [
  'id', 'filePath', 'repoName', 'project', 'startLine', 'endLine', 'content', 'contextPrefix',
  'contextualizedContent', 'language', 'entityType', 'entityName', 'parentEntity', 'tokens',
];
export const WARMUP_FTS_COLUMNS = [...WARMUP_CHUNK_COLUMNS, '_score'];
/** `nprobes` when neither the pinned value nor the calibrated one exists (vector-store.ts DEFAULT_NPROBES). */
const DEFAULT_NPROBES = 150;

/** What makes a stored set stale: the embedding space and the index training. */
export interface WarmupIdentity {
  embeddingModel: string | null;
  embeddingDimensions: number | null;
  /** `vector_index.json` trainedAt: changes when the index is retrained or re-created. */
  trainedAt: string | null;
}

type VectorSpec = Extract<QuerySpec, { kind: 'vector' }>;
type StoredSpec = Exclude<QuerySpec, { kind: 'vector' }> | (Omit<VectorSpec, 'vector'> & { vector: string });

export interface StoredWarmupSet extends WarmupIdentity {
  version: 1;
  seed: number;
  createdAt: string;
  specs: StoredSpec[];
}

/** mulberry32: a small seeded generator, so a seed gives the same set. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeSpec(spec: QuerySpec): StoredSpec {
  if (spec.kind !== 'vector') return spec;
  const { vector, ...rest } = spec;
  return { ...rest, vector: Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64') };
}

function decodeSpec(spec: StoredSpec): QuerySpec {
  if (spec.kind !== 'vector') return spec;
  const bytes = Buffer.from(spec.vector, 'base64');
  const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return { ...spec, vector };
}

/** The stored set's specs; null when the blob is missing or unreadable. */
export async function readWarmupSet(blobs: BlobStorePort): Promise<QuerySpec[] | null> {
  const stored = await blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY).catch(() => null);
  if (!stored || stored.version !== 1 || !Array.isArray(stored.specs)) return null;
  return stored.specs.map(decodeSpec);
}

interface SampledChunk {
  repoName: string;
  entityName: string;
  content: string;
  vector: Float32Array;
}

const esc = (s: string) => s.replace(/'/g, "''");

/** Splits `total` samples over repos in proportion to their row counts
 *  (largest remainder; ties by name, so it needs no randomness). */
function allocate(counts: Map<string, number>, total: number): Map<string, number> {
  const rows = [...counts.values()].reduce((a, b) => a + b, 0);
  const want = Math.min(total, rows);
  const out = new Map<string, number>();
  const rem: Array<{ name: string; frac: number }> = [];
  let given = 0;
  for (const name of [...counts.keys()].sort()) {
    const exact = (counts.get(name)! * want) / rows;
    const whole = Math.floor(exact);
    out.set(name, whole);
    given += whole;
    rem.push({ name, frac: exact - whole });
  }
  rem.sort((a, b) => b.frac - a.frac);
  for (let progressed = true; given < want && progressed;) {
    progressed = false;
    for (const { name } of rem) {
      if (given >= want) break;
      if (out.get(name)! < counts.get(name)!) { out.set(name, out.get(name)! + 1); given++; progressed = true; }
    }
  }
  return out;
}

/** Row count per repo, read as one column in batches. */
async function repoCounts(table: any): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for await (const batch of table.query().select(['repoName'])) {
    const col = batch.getChild('repoName');
    for (let i = 0; col && i < col.length; i++) {
      const name = col.get(i) as string;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

/** `n` distinct values in [0, count), drawn with `rand`, ascending. */
function distinctOffsets(count: number, n: number, rand: () => number): number[] {
  if (n >= count) return Array.from({ length: count }, (_, i) => i);
  const seen = new Set<number>();
  while (seen.size < n) seen.add(Math.floor(rand() * count));
  return [...seen].sort((a, b) => a - b);
}

async function sampleChunks(table: any, total: number, rand: () => number): Promise<SampledChunk[]> {
  const counts = await repoCounts(table);
  const quota = allocate(counts, total);
  const out: SampledChunk[] = [];
  for (const repo of [...counts.keys()].sort()) {
    for (const offset of distinctOffsets(counts.get(repo)!, quota.get(repo) ?? 0, rand)) {
      const rows = await table.query()
        .where(`repoName = '${esc(repo)}'`)
        .select(['repoName', 'entityName', 'content', 'vector'])
        .limit(1).offset(offset).toArray();
      const r = rows[0];
      if (r?.vector) out.push({
        repoName: r.repoName, entityName: r.entityName ?? '', content: r.content ?? '',
        vector: Float32Array.from(r.vector as ArrayLike<number>),
      });
    }
  }
  return out;
}

/** 2 to 4 adjacent words from a line of `content` that has at least two words, or null. */
function phraseFrom(content: string, rand: () => number): string | null {
  const lines = content.split('\n')
    .map((l) => l.match(/[A-Za-z0-9_]+/g) ?? [])
    .filter((w) => w.length >= 2);
  if (lines.length === 0) return null;
  const words = lines[Math.floor(rand() * lines.length)];
  const n = Math.min(words.length, 2 + Math.floor(rand() * 3));
  const start = Math.floor(rand() * (words.length - n + 1));
  return words.slice(start, start + n).join(' ');
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/** The set's specs from `table`: sampled chunks (seeded, spread over repos in
 *  proportion to their chunk counts) turned into the retriever's query kinds,
 *  then shuffled so any 40 consecutive entries mix the kinds. */
export async function buildWarmupSpecs(table: any, seed: number, nprobes: number): Promise<QuerySpec[]> {
  const rand = seededRandom(seed);
  // Spare chunks stand in for sampled ones that cannot make a term or phrase query.
  const pool = shuffle(await sampleChunks(table, TOTAL + 100, rand), rand);
  const specs: QuerySpec[] = [];
  const take = (n: number, make: (c: SampledChunk) => QuerySpec | null) => {
    for (let i = 0, made = 0; i < pool.length && made < n;) {
      const spec = make(pool[i]);
      if (spec) { pool.splice(i, 1); specs.push(spec); made++; } else i++;
    }
  };
  const vector = (c: SampledChunk, where?: string): QuerySpec => ({
    kind: 'vector', vector: c.vector, nprobes, select: [...WARMUP_CHUNK_COLUMNS, '_distance'], limit: 50, ...(where ? { where } : {}),
  });
  take(WARMUP_COUNTS.vector, (c) => vector(c));
  take(WARMUP_COUNTS.vectorRepo, (c) => vector(c, `repoName IN ('${esc(c.repoName)}')`));
  take(WARMUP_COUNTS.term, (c) => c.entityName.length >= 4
    ? { kind: 'match', text: c.entityName, column: 'entityName', and: true, select: WARMUP_FTS_COLUMNS, limit: 80 }
    : null);
  take(WARMUP_COUNTS.phrase, (c) => {
    const text = phraseFrom(c.content, rand);
    return text ? { kind: 'phrase', text, column: 'contextualizedContent', select: WARMUP_FTS_COLUMNS, limit: 20 } : null;
  });
  return shuffle(specs, rand);
}

/** The embedding model the index records (first repo's index_meta.json that names one). */
async function recordedModel(blobs: BlobStorePort): Promise<string | null> {
  try {
    const stats = await blobs.getJson<{ repos?: Array<{ name: string }> }>('index_stats.json');
    for (const r of stats?.repos ?? []) {
      const meta = await blobs.getJson<{ embeddingModel?: string }>(`${r.name}/index_meta.json`);
      if (meta?.embeddingModel) return meta.embeddingModel;
    }
  } catch { /* no model recorded */ }
  return null;
}

/** Vector length of the table's first row, null when empty. */
async function tableDimensions(table: any): Promise<number | null> {
  const rows = await table.query().select(['vector']).limit(1).toArray();
  return rows[0]?.vector ? (rows[0].vector as ArrayLike<number>).length : null;
}

/**
 * Writes the warm-up set at the end of an index run. A set already stored is
 * kept while the seed, embedding model, dimensions and index training are the
 * same; it is regenerated when it is missing, the table was retrained or
 * re-created, or the model or dimensions changed. A failure is logged, not
 * thrown: the set is an aid to the swap, not part of the index.
 */
export async function writeWarmupSet(
  storage: StorageBundle,
  vectorStore: VectorStore,
  opts: { seed: number; log?: (msg: string) => void },
): Promise<void> {
  const log = opts.log ?? ((msg) => console.error(`[knowledge-core] ${msg}`));
  try {
    const table = (vectorStore as unknown as { table?: any }).table;
    if (!table) return;
    const health = await readVectorIndexHealth(storage.blobs);
    const identity: WarmupIdentity = {
      embeddingModel: await recordedModel(storage.blobs),
      embeddingDimensions: await tableDimensions(table),
      trainedAt: health?.trainedAt ?? null,
    };
    const stored = await storage.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY).catch(() => null);
    if (
      stored && stored.version === 1 && stored.specs?.length > 0 && stored.seed === opts.seed
      && stored.embeddingModel === identity.embeddingModel
      && stored.embeddingDimensions === identity.embeddingDimensions
      && stored.trainedAt === identity.trainedAt
    ) return;
    const specs = await buildWarmupSpecs(table, opts.seed, pinnedNprobes() ?? health?.nprobes ?? DEFAULT_NPROBES);
    const set: StoredWarmupSet = {
      version: 1, seed: opts.seed, createdAt: new Date().toISOString(), ...identity, specs: specs.map(encodeSpec),
    };
    await storage.blobs.putJson(WARMUP_SET_KEY, set);
    log(`warm-up set written: ${specs.length} specs (seed ${opts.seed})`);
  } catch (err) {
    log(`warm-up set not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The files under `dir` (recursively; several dirs: the main and side
 *  tables of a side-index snapshot) modified after `sinceMs`, in the order
 *  the page-cache read wants: vector index files, other index files, data
 *  fragments, anything else. */
export async function newDatasetFiles(dir: string | string[], sinceMs: number): Promise<Array<{ path: string; size: number }>> {
  const ranked: Array<{ rank: number; path: string; size: number }> = [];
  const walk = async (d: string): Promise<void> => {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      let s;
      try { s = await stat(p); } catch { continue; }
      if (!s.isFile() || s.mtimeMs <= sinceMs) continue;
      const inIndices = p.includes('/_indices/');
      const rank = inIndices && (e.name === 'index.idx' || e.name === 'auxiliary.idx') ? 0 : inIndices ? 1 : p.includes('/data/') ? 2 : 3;
      ranked.push({ rank, path: p, size: s.size });
    }
  };
  for (const d of Array.isArray(dir) ? dir : [dir]) await walk(d);
  ranked.sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : 1));
  return ranked.map(({ path, size }) => ({ path, size }));
}

/** Reads `files` one at a time in 1 MiB blocks into the page cache, stopping at
 *  `maxBytes` read or `maxSeconds`. The reads run on libuv's pool, so the host's
 *  event loop keeps serving live queries. */
export async function readIntoPageCache(
  files: Array<{ path: string; size: number }>,
  limits: { maxBytes: number; maxSeconds: number },
): Promise<{ bytes: number; seconds: number }> {
  const started = Date.now();
  const block = Buffer.allocUnsafe(1 << 20);
  let bytes = 0;
  const done = () => bytes >= limits.maxBytes || Date.now() - started >= limits.maxSeconds * 1000;
  for (const f of files) {
    if (done()) break;
    let fh;
    try { fh = await open(f.path, 'r'); } catch { continue; } // pruned meanwhile
    try {
      while (!done()) {
        const { bytesRead } = await fh.read(block, 0, block.length, null);
        if (bytesRead === 0) break;
        bytes += bytesRead;
      }
    } catch { /* unreadable: next file */ } finally {
      await fh.close();
    }
  }
  return { bytes, seconds: (Date.now() - started) / 1000 };
}
