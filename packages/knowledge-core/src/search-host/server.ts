/**
 * The search host (search-host plan §4.3): one process runs every LanceDB
 * read for the processes that connect to its Unix socket, so one Session
 * cache serves them all. It executes queries and holds no search logic:
 * decode the spec, build the query (`buildQuery`), run it, send back the
 * Arrow IPC bytes.
 *
 * Tables open on first use, per project, through the same storage resolution
 * as a VectorStore, on connections that share one Session. Consistency is
 * lazy (no readConsistencyInterval): a table moves to the writer's latest
 * version only when the project's index generation changes (polled) or on
 * `refresh()`, not at each write. An index run bumps the generation before it
 * writes its vectors too, so a poll during the run can move to a version
 * with part of them, as a worker's retriever check does without the host.
 * Queries already running finish on the snapshot they started on.
 *
 * Side index on (CODE_SEARCH_SIDE_INDEX=1) with a published manifest:
 * the host keeps a map generation → snapshot (both
 * tables pinned to the manifest's versions, read through the merging
 * executor) holding the current snapshot and the previous one. A request
 * naming a generation reads that snapshot, or gets `snapshot-gone` when the
 * host no longer holds it. The previous snapshot is dropped once no request
 * uses it and 120 s have passed since the swap, or a newer swap happened. A
 * fold-in generation is always warmed before the swap, with up to three time
 * budgets; another generation is warmed when swap warm-up is on.
 */

import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, unlinkSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KnowledgeConfig } from '../config.js';
import { indexFingerprint } from '../indexer.js';
import { lanceCacheBudget, resolveStorage, resolveVectorTarget } from '../storage/resolve.js';
import { sharedSession } from '../vector-store.js';
import { LocalExecutor, decodeQuerySpec, type QuerySpec, type TableExecutor } from '../table-executor.js';
import { newDatasetFiles, readIntoPageCache, readWarmupSet } from '../warmup-set.js';
import { MAIN_TABLE, SIDE_TABLE, readSideManifest, sideIndexOn, type SideManifest } from '../side-index/manifest.js';
import { openSnapshot, snapshotFingerprint, type Snapshot } from '../side-index/snapshot.js';
import { SnapshotGoneError } from './client.js';
import {
  FrameDecoder, FrameError, SNAPSHOT_GONE, encodeFrame, type Frame, type ReplyHeader, type RequestHeader, type SnapshotInfo,
} from './protocol.js';

/** Warm before swap. Off unless CODE_SEARCH_SWAP_WARMUP is "1". */
export interface SwapWarmupOptions {
  /** Default: CODE_SEARCH_SWAP_WARMUP === '1'. */
  enabled?: boolean;
  /** Time budget of the query rounds. Default: CODE_SEARCH_SWAP_WARMUP_SECONDS, else 180. */
  seconds?: number;
  /** Page-cache read cap in bytes. Default min(25% of MemTotal, 16 GiB). */
  pageCacheMaxBytes?: number;
  /** Page-cache read time cap. Default 60 s. */
  pageCacheSeconds?: number;
  /** Warm-up queries run in all, reference round excluded. Default 600. */
  maxSpecs?: number;
  /** Test hook: replaces a warm-up query's measured time (and may wait). */
  measureMs?: (ms: number, ctx: { handle: 'current' | 'next'; round: number; kind: string }) => number | Promise<number>;
}

export interface SearchHostOptions {
  socketPath: string;
  /** Storage config the tables resolve through (as resolveStorage takes it). */
  config?: KnowledgeConfig;
  /** Queries running at once; more wait in a queue. Default 32. */
  maxQueries?: number;
  /** Vector queries running at once (within maxQueries). Default 8. */
  maxVectorQueries?: number;
  /** How often to check each open table's index generation; 0 = never. Default 30 s. */
  pollMs?: number;
  swapWarmup?: SwapWarmupOptions;
  /** Side index: how long the previous snapshot is kept after a swap while
   *  no request uses it. Default 120 s. */
  previousSnapshotMs?: number;
  log?: (msg: string) => void;
}

/** Percentiles over the last {@link SAMPLES} queries, in ms. */
export interface LatencySummary {
  p50: number;
  p95: number;
  max: number;
}

export interface SearchHostStats {
  pid: number;
  uptimeSec: number;
  memory: { rss: number; heapUsed: number; external: number; arrayBuffers: number };
  /** The LanceDB Session cache (index + metadata); maxBytes is its budget
   *  from config.storage.cache, null for LanceDB's defaults. */
  cache: { sizeBytes: number; items: number; maxBytes: number | null };
  /** MALLOC_ARENA_MAX in this process's environment (glibc), null when unset. */
  mallocArenaMax: string | null;
  inFlight: number;
  inFlightVector: number;
  queued: number;
  limits: { queries: number; vectorQueries: number };
  queries: number;
  errors: number;
  queueWaitMs: LatencySummary;
  queryMs: LatencySummary;
  tables: Array<{ project: string; version: number; generation: string; refreshedAt: string }>;
}

export interface SearchHost {
  readonly socketPath: string;
  /** Move open tables (of `project`, or all) to the writer's latest version. */
  refresh(project?: string): Promise<void>;
  stats(): SearchHostStats;
  close(): Promise<void>;
}

/** Latency samples kept for the stats percentiles. */
const SAMPLES = 1000;

interface HostTable {
  project: string;
  db: any; // lancedb.Connection
  table: any; // lancedb.Table: the snapshot new queries run on (side index: main, pinned)
  executor: TableExecutor;
  /** Index generation (indexFingerprint, or the manifest's) when the snapshot was taken. */
  fingerprint: string;
  version: number;
  refreshedAt: number;
  refreshing?: Promise<void>;
  /** Side index with a manifest: generation → snapshot held. */
  snaps?: Map<number, HeldSnapshot>;
  /** The current snapshot's generation, and the one it replaced. */
  generation?: number;
  previous?: number;
}

interface HeldSnapshot {
  snap: Snapshot;
  /** Requests running on it now. */
  inUse: number;
  /** When a newer snapshot replaced it as current. */
  swappedOutAt?: number;
}

/** Up to `limit` holders at once; the rest wait in order. */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(readonly limit: number) {}

  acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next(); // the slot passes straight to the next waiter
    else this.active--;
  }
}

class Samples {
  private readonly values: number[] = [];
  private next = 0;

  add(ms: number): void {
    if (this.values.length < SAMPLES) this.values.push(ms);
    else this.values[this.next] = ms;
    this.next = (this.next + 1) % SAMPLES;
  }

  summary(): LatencySummary {
    if (this.values.length === 0) return { p50: 0, p95: 0, max: 0 };
    const sorted = [...this.values].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    const round = (n: number) => Math.round(n * 10) / 10;
    return { p50: round(at(0.5)), p95: round(at(0.95)), max: round(sorted[sorted.length - 1]) };
  }
}

/** Warm-up rounds: specs per round and queries at once. */
const WARM_ROUND = 40;
const WARM_CONCURRENCY = 2;
const GIB = 2 ** 30;

interface Timed { kind: string; ms: number }

function quantile(sorted: number[], q: number): number {
  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

/** p50 per kind, and p95 and max over the whole round. */
function summarise(round: Timed[]): { p50: Map<string, number>; p95: number; max: number } {
  const byKind = new Map<string, number[]>();
  for (const t of round) (byKind.get(t.kind) ?? byKind.set(t.kind, []).get(t.kind)!).push(t.ms);
  const p50 = new Map<string, number>();
  for (const [kind, ms] of byKind) p50.set(kind, quantile(ms.sort((a, b) => a - b), 0.5));
  const all = round.map((t) => t.ms).sort((a, b) => a - b);
  return { p50, p95: quantile(all, 0.95), max: all.length ? all[all.length - 1] : 0 };
}

/** A round is steady when, for every kind the reference also has, p50 <= 1.2 x
 *  the reference p50, and its slowest query is <= 2 x the reference p95. */
function steady(round: Timed[], ref: ReturnType<typeof summarise>): boolean {
  const now = summarise(round);
  let compared = 0;
  for (const [kind, p50] of now.p50) {
    const base = ref.p50.get(kind);
    if (base === undefined) continue;
    compared++;
    if (p50 > 1.2 * base) return false;
  }
  return compared > 0 && now.max <= 2 * ref.p95;
}

class SearchHostServer implements SearchHost {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly tables = new Map<string, Promise<HostTable | null>>();
  /** The tables open now (settled `tables` entries). */
  private readonly opened = new Map<string, HostTable>();
  private readonly sessions = new Set<any>(); // lancedb.Session
  private defaultSession?: any;
  private readonly slots: Semaphore;
  private readonly vectorSlots: Semaphore;
  private readonly queueWait = new Samples();
  private readonly queryTime = new Samples();
  private readonly startedAt = Date.now();
  private readonly log: (msg: string) => void;
  private poll?: NodeJS.Timeout;
  private inFlight = 0;
  private inFlightVector = 0;
  private queued = 0;
  private queries = 0;
  private errors = 0;
  private readonly warm: Required<Pick<SwapWarmupOptions, 'enabled' | 'seconds' | 'pageCacheMaxBytes' | 'pageCacheSeconds' | 'maxSpecs'>> & Pick<SwapWarmupOptions, 'measureMs'>;
  private readonly previousSnapshotMs: number;

  constructor(private readonly opts: SearchHostOptions) {
    const w = opts.swapWarmup ?? {};
    const envSeconds = Number(process.env.CODE_SEARCH_SWAP_WARMUP_SECONDS);
    this.warm = {
      enabled: w.enabled ?? process.env.CODE_SEARCH_SWAP_WARMUP === '1',
      seconds: w.seconds ?? (envSeconds > 0 ? envSeconds : 180),
      pageCacheMaxBytes: w.pageCacheMaxBytes ?? Math.min(totalmem() * 0.25, 16 * GIB),
      pageCacheSeconds: w.pageCacheSeconds ?? 60,
      maxSpecs: w.maxSpecs ?? 600,
      measureMs: w.measureMs,
    };
    this.previousSnapshotMs = opts.previousSnapshotMs ?? 120_000;
    this.slots = new Semaphore(opts.maxQueries ?? 32);
    this.vectorSlots = new Semaphore(opts.maxVectorQueries ?? 8);
    this.log = opts.log ?? ((msg) => console.error(`[knowledge-core] ${msg}`));
    this.server = createServer((socket) => this.accept(socket));
  }

  get socketPath(): string {
    return this.opts.socketPath;
  }

  async listen(): Promise<void> {
    // A host that crashed left its socket file; listen() fails while it exists.
    try { unlinkSync(this.opts.socketPath); } catch { /* none */ }
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.opts.socketPath, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    chmodSync(this.opts.socketPath, 0o600);
    const pollMs = this.opts.pollMs ?? 30_000;
    if (pollMs > 0) {
      this.poll = setInterval(() => void this.pollGenerations(), pollMs);
      this.poll.unref();
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    const decoder = new FrameDecoder();
    let broken = false;
    socket.on('data', (chunk: Buffer) => {
      if (broken) return;
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        // The stream can't be resynchronised: say why, then hang up.
        broken = true;
        socket.end(encodeFrame({ id: 0, ok: false, error: (err as Error).message } satisfies ReplyHeader));
        return;
      }
      for (const frame of frames) void this.handle(socket, frame);
    });
    socket.on('error', () => { /* the client went away; 'close' follows */ });
    socket.on('close', () => this.sockets.delete(socket));
  }

  private async handle(socket: Socket, frame: Frame): Promise<void> {
    const header = frame.header as RequestHeader;
    const id = typeof header?.id === 'number' ? header.id : 0;
    const reply = (h: Omit<ReplyHeader, 'id'>, body?: Uint8Array) => {
      if (socket.destroyed) return;
      let bytes: Buffer;
      try {
        bytes = encodeFrame({ id, ...h }, body);
      } catch (err) {
        if (!(err instanceof FrameError)) throw err;
        this.errors++;
        bytes = encodeFrame({ id, ok: false, error: `result too large: ${err.message}` });
      }
      socket.write(bytes);
    };
    try {
      switch (header?.op) {
        case 'stats':
          return reply({ ok: true, result: this.stats() });
        case 'run': {
          const spec = decodeQuerySpec(header.spec!, frame.body);
          const table = await this.table(header.project);
          if (!table) return reply({ ok: true, noTable: true });
          // The snapshot is read once the query may start, so a query that
          // waited through a refresh runs on the new one.
          const bytes = await this.limited(spec.kind === 'vector', () => this.onSnapshot(table, header.snapshot, (ex) => ex.runArrow(spec)));
          return reply({ ok: true }, bytes);
        }
        case 'listIndices': {
          const table = await this.table(header.project);
          return reply(table ? { ok: true, result: await this.onSnapshot(table, header.snapshot, (ex) => ex.listIndices()) } : { ok: true, noTable: true });
        }
        case 'countRows': {
          const table = await this.table(header.project);
          return reply(table ? { ok: true, result: await this.onSnapshot(table, header.snapshot, (ex) => ex.countRows()) } : { ok: true, noTable: true });
        }
        case 'snapshot': {
          const table = await this.table(header.project);
          if (!table) return reply({ ok: true, noTable: true });
          const m = table.generation === undefined ? null : table.snaps!.get(table.generation)!.snap.manifest;
          const result: SnapshotInfo | null = m && { generation: m.generation, commits: m.commits, vectorIndex: m.vectorIndex };
          return reply({ ok: true, result });
        }
        default:
          return reply({ ok: false, error: `unknown op ${JSON.stringify(header?.op)}` });
      }
    } catch (err) {
      if (err instanceof SnapshotGoneError) return reply({ ok: false, retryable: true, error: SNAPSHOT_GONE });
      this.errors++;
      return reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Runs `read` on the snapshot a request names (side index), or on the
   *  current one when it names none. A generation the host no longer holds is
   *  SnapshotGoneError, as is a held one whose files are gone: that one is
   *  dropped and the host reopens on the current manifest. */
  private async onSnapshot<T>(entry: HostTable, generation: number | undefined, read: (ex: TableExecutor) => Promise<T>): Promise<T> {
    if (generation === undefined) return read(entry.executor);
    const held = entry.snaps?.get(generation);
    if (!held) throw new SnapshotGoneError(generation);
    held.inUse++;
    try {
      return await read(held.snap.executor);
    } catch (err) {
      if (err instanceof SnapshotGoneError && entry.snaps?.get(generation) === held) {
        this.log(`search host: "${entry.project}" generation ${generation} is gone (${err.message}); reopening on the current manifest`);
        const current = generation === entry.generation;
        if (!current) entry.snaps.delete(generation);
        void this.reopen(entry, entry.fingerprint, 'snapshot gone', current);
      }
      throw err;
    } finally {
      held.inUse--;
      this.sweep(entry);
    }
  }

  /** Drops snapshots other than the current one that no request uses, once
   *  120 s passed since they were swapped out or a newer swap happened. */
  private sweep(entry: HostTable): void {
    if (!entry.snaps) return;
    const now = Date.now();
    for (const [g, held] of entry.snaps) {
      if (g === entry.generation || held.inUse > 0) continue;
      if (g === entry.previous && held.swappedOutAt !== undefined && now - held.swappedOutAt < this.previousSnapshotMs) continue;
      entry.snaps.delete(g);
      try { held.snap.close(); } catch { /* already closed */ }
      this.log(`search host: "${entry.project}" dropped generation ${g}`);
    }
  }

  /** Runs `query` once a slot (and, for a vector query, a vector slot) is free. */
  private async limited<T>(vector: boolean, query: () => Promise<T>): Promise<T> {
    const queuedAt = performance.now();
    this.queued++;
    // Vector slot first: a vector query waiting for one holds no general slot.
    if (vector) await this.vectorSlots.acquire();
    await this.slots.acquire();
    this.queued--;
    const startedAt = performance.now();
    this.queueWait.add(startedAt - queuedAt);
    this.inFlight++;
    if (vector) this.inFlightVector++;
    try {
      return await query();
    } finally {
      this.queryTime.add(performance.now() - startedAt);
      this.queries++;
      this.inFlight--;
      if (vector) this.inFlightVector--;
      this.slots.release();
      if (vector) this.vectorSlots.release();
    }
  }

  /** The project's table, opened on first use; null while it has none (the
   *  next request looks again). */
  private table(project: string | undefined): Promise<HostTable | null> {
    if (!project) return Promise.reject(new Error('request names no project'));
    let table = this.tables.get(project);
    if (!table) {
      table = this.open(project);
      this.tables.set(project, table);
      table.then(
        (t) => { if (!t) this.tables.delete(project); },
        () => this.tables.delete(project),
      );
    }
    return table;
  }

  private async open(project: string): Promise<HostTable | null> {
    const storage = resolveStorage(project, this.opts.config);
    const target = resolveVectorTarget(project, this.opts.config);
    // Read before opening: a generation bumped meanwhile is caught by the poll.
    const manifest = sideIndexOn() ? await readSideManifest(storage.blobs) : null;
    const fingerprint = manifest ? snapshotFingerprint(manifest.generation) : await indexFingerprint(storage.basePath, storage.blobs);
    const lancedb = await import('@lancedb/lancedb');
    const session = target.cacheBudget
      ? sharedSession(lancedb, target.cacheBudget)
      : (this.defaultSession ??= lancedb.Session.default());
    this.sessions.add(session);
    const db = await lancedb.connect({
      uri: target.uri,
      ...(target.storageOptions ? { storageOptions: target.storageOptions } : {}),
      session,
    });
    if (manifest) {
      const snap = await openSnapshot(db, manifest, this.log);
      const entry: HostTable = {
        project, db, table: snap.main, executor: snap.executor, fingerprint, version: manifest.main.version, refreshedAt: 0,
        snaps: new Map([[manifest.generation, { snap, inUse: 0 }]]), generation: manifest.generation,
      };
      // A new host (a restart, perhaps in the middle of a fold-in's warm-up)
      // warms the current snapshot before serving it: page cache from every
      // file of both tables, query rounds measured against its own first one.
      // Requests for the project wait meanwhile.
      await this.warmUp(entry, snap.executor, `generation ${manifest.generation} (opened)`, [MAIN_TABLE, SIDE_TABLE], true);
      entry.refreshedAt = Date.now();
      this.log(`search host: opened "${project}" at generation ${manifest.generation} (chunks@${manifest.main.version}, chunks_side@${manifest.side.version})`);
      this.opened.set(project, entry);
      return entry;
    }
    let table: any;
    try {
      table = await db.openTable('chunks');
    } catch {
      return null; // not written yet, as for a VectorStore: no rows
    }
    const version = await table.version();
    this.log(`search host: opened "${project}" at version ${version}`);
    const entry: HostTable = { project, db, table, executor: new LocalExecutor(table), fingerprint, version, refreshedAt: Date.now() };
    this.opened.set(project, entry);
    return entry;
  }

  /** Reopens the table on its connection: the latest manifest and index
   *  metadata, while caches for index files that didn't change stay warm.
   *  A reopen rather than checkoutLatest(), which only moves forward and so
   *  never sees a table the writer re-created (a corrupt-store heal starts
   *  over at version 1). Queries already running keep the old snapshot. */
  private reopen(entry: HostTable, fingerprint: string, why: string, force = false): Promise<void> {
    entry.refreshing ??= (async () => {
      try {
        const manifest = sideIndexOn() ? await readSideManifest(resolveStorage(entry.project, this.opts.config).blobs) : null;
        if (manifest) return await this.reopenSnapshot(entry, manifest, why, force);
        const table = await entry.db.openTable('chunks');
        const version = await table.version();
        if (this.warm.enabled) {
          // Nothing new: keep the warm handle, skip the warm-up.
          if (version === entry.version && !entry.snaps) {
            entry.fingerprint = fingerprint;
            this.log(`search host: "${entry.project}" unchanged at version ${version} (${why}), no swap`);
            return;
          }
          await this.warmUp(entry, new LocalExecutor(table), `version ${version}`, [MAIN_TABLE], true);
        }
        entry.table = table;
        entry.executor = new LocalExecutor(table);
        entry.fingerprint = fingerprint;
        entry.version = version;
        entry.refreshedAt = Date.now();
        // No manifest any more (side index retired): requests naming a
        // generation get snapshot-gone and rebind to the latest table.
        entry.snaps = entry.generation = entry.previous = undefined;
        this.log(`search host: "${entry.project}" now at version ${version} (${why})`);
      } catch (err) {
        this.log(`search host: refreshing "${entry.project}" failed, still at version ${entry.version}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        entry.refreshing = undefined;
      }
    })();
    return entry.refreshing;
  }

  /** Side index: moves `entry` to manifest `m`'s snapshot. A fold-in
   *  generation (a new fold epoch, or the first snapshot after the latest
   *  table) is always warmed first, with up to three budgets while it stops
   *  on the budget; another one when swap warm-up is on. Searches stay on the
   *  current snapshot until the swap. */
  private async reopenSnapshot(entry: HostTable, m: SideManifest, why: string, force: boolean): Promise<void> {
    if (m.generation === entry.generation && !force) {
      entry.fingerprint = snapshotFingerprint(m.generation);
      this.log(`search host: "${entry.project}" unchanged at generation ${m.generation} (${why}), no swap`);
      return;
    }
    const next = await openSnapshot(entry.db, m, this.log);
    const cur = entry.generation === undefined ? undefined : entry.snaps?.get(entry.generation);
    const foldIn = !cur || cur.snap.manifest.foldEpoch !== m.foldEpoch;
    const label = `generation ${m.generation}${foldIn ? ' (fold-in)' : ''}`;
    if (foldIn || this.warm.enabled) {
      let stop = await this.warmUp(entry, next.executor, label, [MAIN_TABLE, SIDE_TABLE], true);
      for (let extra = 0; foldIn && stop === 'budget' && extra < 2; extra++) {
        stop = await this.warmUp(entry, next.executor, `${label}, budget ${extra + 2}`, [MAIN_TABLE, SIDE_TABLE], false);
      }
    }
    entry.snaps ??= new Map();
    const replaced = entry.snaps.get(m.generation);
    entry.snaps.set(m.generation, { snap: next, inUse: 0 });
    if (cur && entry.generation !== m.generation) {
      cur.swappedOutAt = Date.now();
      entry.previous = entry.generation;
    }
    entry.generation = m.generation;
    entry.table = next.main;
    entry.executor = next.executor;
    entry.fingerprint = snapshotFingerprint(m.generation);
    entry.version = m.main.version;
    entry.refreshedAt = Date.now();
    if (replaced && replaced.inUse === 0) { try { replaced.snap.close(); } catch { /* closed */ } }
    this.log(`search host: "${entry.project}" now at generation ${m.generation} (chunks@${m.main.version}, chunks_side@${m.side.version}) (${why})`);
    this.sweep(entry);
    setTimeout(() => this.sweep(entry), this.previousSnapshotMs + 10).unref();
  }

  /** Warms `next` (version `version`) before the swap: page cache, then query
   *  rounds against the warm current handle's timings. Live queries keep
   *  running on the current handle throughout. An error is logged and the
   *  caller swaps anyway. */
  private async warmUp(entry: HostTable, nextExec: TableExecutor, label: string, tables: string[], pageCache: boolean): Promise<string> {
    const started = Date.now();
    let queries = 0;
    let stop = 'none';
    let page = { bytes: 0, seconds: 0 };
    try {
      const target = resolveVectorTarget(entry.project, this.opts.config);
      const dirs = tables.map((t) => localDatasetDir(target.uri, t)).filter((d): d is string => d !== null);
      if (pageCache && dirs.length > 0) {
        page = await readIntoPageCache(await newDatasetFiles(dirs, entry.refreshedAt), {
          maxBytes: this.warm.pageCacheMaxBytes, maxSeconds: this.warm.pageCacheSeconds,
        });
      }
      const specs = await readWarmupSet(resolveStorage(entry.project, this.opts.config).blobs);
      if (specs && specs.length > 0) {
        const adapt = (s: QuerySpec): QuerySpec => s.kind === 'vector' && target.indexConfig
          ? { ...s, nprobes: target.indexConfig.nprobes ?? s.nprobes, refineFactor: target.indexConfig.refineFactor ?? s.refineFactor }
          : s;
        const set = specs.map(adapt);
        const ref = summarise((await this.warmRound(entry.executor, set.slice(0, WARM_ROUND), 'current', -1, Infinity)).timed);
        const deadline = Date.now() + this.warm.seconds * 1000;
        let calm = 0;
        stop = 'budget';
        for (let round = 0; ; round++) {
          if (queries >= this.warm.maxSpecs) { stop = 'cap'; break; }
          if (Date.now() >= deadline) { stop = 'budget'; break; }
          const take = Math.min(WARM_ROUND, this.warm.maxSpecs - queries);
          const batch = Array.from({ length: take }, (_, j) => set[(round * WARM_ROUND + j) % set.length]);
          const { timed, dispatched } = await this.warmRound(nextExec, batch, 'next', round, deadline);
          queries += dispatched;
          if (dispatched < take) { stop = 'budget'; break; }
          calm = steady(timed, ref) ? calm + 1 : 0;
          if (calm >= 2) { stop = 'steady'; break; }
        }
      }
    } catch (err) {
      this.log(`search host: warming "${entry.project}" failed, swapping anyway: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.log(
      `search host: "${entry.project}" warmed ${label} in ${((Date.now() - started) / 1000).toFixed(1)} s ` +
      `(${queries} queries, page cache ${(page.bytes / GIB).toFixed(3)} GB in ${page.seconds.toFixed(1)} s; stop: ${stop})`,
    );
    return stop;
  }

  /** Runs `specs` on `executor`, two at a time, until `deadline` (no more are
   *  started after it). Failed queries are logged once per round and not timed. */
  private async warmRound(
    executor: TableExecutor, specs: QuerySpec[], handle: 'current' | 'next', round: number, deadline: number,
  ): Promise<{ timed: Timed[]; dispatched: number }> {
    const timed: Timed[] = [];
    let next = 0;
    let failures = 0;
    const worker = async () => {
      while (next < specs.length && Date.now() < deadline) {
        const spec = specs[next++];
        const kind = spec.kind === 'vector' && spec.where ? 'vector+repo' : spec.kind;
        const t0 = performance.now();
        try {
          await executor.runArrow(spec);
          const ms = performance.now() - t0;
          timed.push({ kind, ms: this.warm.measureMs ? await this.warm.measureMs(ms, { handle, round, kind }) : ms });
        } catch (err) {
          if (failures++ === 0) this.log(`search host: a warm-up ${kind} query failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: WARM_CONCURRENCY }, worker));
    return { timed, dispatched: next };
  }

  async refresh(project?: string): Promise<void> {
    const entries = [...this.opened.values()].filter((t) => !project || t.project === project);
    await Promise.all(entries.map(async (entry) => {
      const storage = resolveStorage(entry.project, this.opts.config);
      await entry.refreshing;
      await this.reopen(entry, await this.fingerprint(storage), 'refresh');
    }));
  }

  /** Moves each open table whose index generation changed. */
  private async pollGenerations(): Promise<void> {
    for (const entry of [...this.opened.values()]) {
      try {
        const storage = resolveStorage(entry.project, this.opts.config);
        const fingerprint = await this.fingerprint(storage);
        if (fingerprint !== entry.fingerprint && !entry.refreshing) await this.reopen(entry, fingerprint, 'new index generation');
      } catch (err) {
        this.log(`search host: generation check for "${entry.project}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The readers' fingerprint: the manifest's generation (side index), else
   *  the index generation. */
  private async fingerprint(storage: { basePath: string; blobs: Parameters<typeof indexFingerprint>[1] }): Promise<string> {
    const m = sideIndexOn() ? await readSideManifest(storage.blobs) : null;
    return m ? snapshotFingerprint(m.generation) : indexFingerprint(storage.basePath, storage.blobs);
  }

  stats(): SearchHostStats {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    let sizeBytes = 0;
    let items = 0;
    const budget = lanceCacheBudget(this.opts.config?.storage?.cache);
    for (const s of this.sessions) {
      sizeBytes += Number(s.sizeBytes());
      items += s.approxNumItems();
    }
    return {
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      memory: { rss, heapUsed, external, arrayBuffers },
      cache: { sizeBytes, items, maxBytes: budget ? budget.indexCacheBytes + budget.metadataCacheBytes : null },
      mallocArenaMax: process.env.MALLOC_ARENA_MAX ?? null,
      inFlight: this.inFlight,
      inFlightVector: this.inFlightVector,
      queued: this.queued,
      limits: { queries: this.slots.limit, vectorQueries: this.vectorSlots.limit },
      queries: this.queries,
      errors: this.errors,
      queueWaitMs: this.queueWait.summary(),
      queryMs: this.queryTime.summary(),
      tables: [...this.opened.values()].map((t) => ({
        project: t.project, version: t.version, generation: t.fingerprint, refreshedAt: new Date(t.refreshedAt).toISOString(),
      })),
    };
  }

  async close(): Promise<void> {
    if (this.poll) clearInterval(this.poll);
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    // Clients see the connection drop (retryable) and reconnect to the next host.
    for (const socket of this.sockets) socket.destroy();
    await closed;
    try { unlinkSync(this.opts.socketPath); } catch { /* already gone */ }
  }
}

/** The dataset directory of table `table` at a local URI (a path or file://), null for object stores. */
function localDatasetDir(uri: string, table: string): string | null {
  if (uri.startsWith('file://')) return join(fileURLToPath(uri), `${table}.lance`);
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? null : join(uri, `${table}.lance`);
}

/** Starts a search host listening on `opts.socketPath` (mode 0600). */
export async function startSearchHost(opts: SearchHostOptions): Promise<SearchHost> {
  const host = new SearchHostServer(opts);
  await host.listen();
  return host;
}
