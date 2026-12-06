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
 */

import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, unlinkSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { KnowledgeConfig } from '../config.js';
import { indexFingerprint } from '../indexer.js';
import { lanceCacheBudget, resolveStorage, resolveVectorTarget } from '../storage/resolve.js';
import { sharedSession } from '../vector-store.js';
import { LocalExecutor, decodeQuerySpec } from '../table-executor.js';
import { FrameDecoder, FrameError, encodeFrame, type Frame, type ReplyHeader, type RequestHeader } from './protocol.js';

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
  table: any; // lancedb.Table: the snapshot new queries run on
  executor: LocalExecutor;
  /** Index generation (indexFingerprint) when the snapshot was taken. */
  fingerprint: string;
  version: number;
  refreshedAt: number;
  refreshing?: Promise<void>;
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

  constructor(private readonly opts: SearchHostOptions) {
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
          const bytes = await this.limited(spec.kind === 'vector', () => table.executor.runArrow(spec));
          return reply({ ok: true }, bytes);
        }
        case 'listIndices': {
          const table = await this.table(header.project);
          return reply(table ? { ok: true, result: await table.table.listIndices() } : { ok: true, noTable: true });
        }
        case 'countRows': {
          const table = await this.table(header.project);
          return reply(table ? { ok: true, result: await table.table.countRows() } : { ok: true, noTable: true });
        }
        default:
          return reply({ ok: false, error: `unknown op ${JSON.stringify(header?.op)}` });
      }
    } catch (err) {
      this.errors++;
      return reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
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
    const fingerprint = await indexFingerprint(storage.basePath, storage.blobs);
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
  private reopen(entry: HostTable, fingerprint: string, why: string): Promise<void> {
    entry.refreshing ??= (async () => {
      try {
        const table = await entry.db.openTable('chunks');
        const version = await table.version();
        entry.table = table;
        entry.executor = new LocalExecutor(table);
        entry.fingerprint = fingerprint;
        entry.version = version;
        entry.refreshedAt = Date.now();
        this.log(`search host: "${entry.project}" now at version ${version} (${why})`);
      } catch (err) {
        this.log(`search host: refreshing "${entry.project}" failed, still at version ${entry.version}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        entry.refreshing = undefined;
      }
    })();
    return entry.refreshing;
  }

  async refresh(project?: string): Promise<void> {
    const entries = [...this.opened.values()].filter((t) => !project || t.project === project);
    await Promise.all(entries.map(async (entry) => {
      const storage = resolveStorage(entry.project, this.opts.config);
      await entry.refreshing;
      await this.reopen(entry, await indexFingerprint(storage.basePath, storage.blobs), 'refresh');
    }));
  }

  /** Moves each open table whose index generation changed. */
  private async pollGenerations(): Promise<void> {
    for (const entry of [...this.opened.values()]) {
      try {
        const storage = resolveStorage(entry.project, this.opts.config);
        const fingerprint = await indexFingerprint(storage.basePath, storage.blobs);
        if (fingerprint !== entry.fingerprint && !entry.refreshing) await this.reopen(entry, fingerprint, 'new index generation');
      } catch (err) {
        this.log(`search host: generation check for "${entry.project}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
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

/** Starts a search host listening on `opts.socketPath` (mode 0600). */
export async function startSearchHost(opts: SearchHostOptions): Promise<SearchHost> {
  const host = new SearchHostServer(opts);
  await host.listen();
  return host;
}
