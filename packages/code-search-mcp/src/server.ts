/**
 * MCP Server — registers tools and resources, handles lifecycle.
 * Supports stdio (default) and HTTP transports with auth.
 *
 * The server process is itself the index writer for the project it serves
 * (startup index, POST /index, scheduled reindex; in cluster mode each run is a
 * child process the primary forks, see index-child.ts) and searches in-process; it
 * never routes to a running code-search-daemon — only the `code-search` CLI
 * picks a daemon backend. Don't point a daemon and a server at the same
 * project + data dir: both would write the same KB.
 */

import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import cluster from 'node:cluster';
import { tmpdir } from 'node:os';

import { registerSearchTools, handleSearchTool } from './tools/search.js';
import { registerGraphTools, handleGraphTool } from './tools/graph.js';
import { registerProfileTools, handleProfileTool } from './tools/profile.js';
import { registerIndexTools, handleIndexTool } from './tools/index-tools';
import { registerFileTools, handleFileTool, localRefStore } from './tools/files.js';
import { registerGrepTools, handleGrepTool } from './tools/grep.js';
import { registerCommitTools, handleCommitTool } from './tools/commits.js';
import { registerLineHistoryTools, handleLineHistoryTool } from './tools/line-history.js';
import { registerPullRequestTools, handlePullRequestTool } from './tools/pull-requests.js';
import { serveGrepPool } from './grep-pool.js';
import { serveRefPool } from './ref-pool.js';
import { registerResources, registerResourceTemplates, handleResource } from './resources/resources';
import {
  getBlobStore,
  readVectorIndexHealth,
  indexFromPath,
  invalidateRetriever,
  refreshRetriever,
  sideIndexFoldDue,
  sideIndexOn,
  sideIndexStatus,
  KnowledgeIndexer,
  type KnowledgeConfig,
  type SearchHostStats,
} from '@esankhan3/anvil-knowledge-core';
import { loadServerConfig, resolvedKnowledgeConfig } from './core/env-config.js';
import { PACKAGE_VERSION } from './core/version.js';
import { startHttpTransport, HttpError, type AuthzDecision, type IndexRequestBody } from './transports/http-transport.js';
import type { AuthIdentity } from './middleware/auth.js';
import { localRateHit, localRateLimiter, type RateDecision, type RateLimiter } from './middleware/rate-limit.js';
import { ProjectRegistry, projectAccessAllowed, projectQuotaKey } from './projects/registry.js';
import { metrics, searchHostGauges } from './observability/metrics.js';
import { getComponentLogger } from './observability/logger.js';
import { quarantinedOrNull } from './tools/quarantine.js';
import type { IndexChildMessage, IndexChildRun } from './index-child.js';
import type { PrimaryToSearchHost, SearchHostToPrimary } from './search-host.js';
import { githubClient, githubCredentials } from './github/shared.js';
import { MergePoller, mirrorPollerMetrics, pollerMetricsText } from './fresh/poller.js';
import { IndexScheduler, schedulerSettings } from './fresh/scheduler.js';
import { gcVersions, FRESH_LIMITS } from './fresh/clone-versions.js';
import { DEFAULT_ZOEKT_ADDR } from './zoekt/index.js';
import { newIndexingState, parseRunSummary, recordRunFailure, recordRunSuccess, type IndexingState, type RunSummary } from './index-status.js';

const log = getComponentLogger('code-search-mcp');

// State shared across tools (IndexingState and its JSON shape: index-status.ts)
export type { IndexingState };

export interface ServerContext {
  projectName: string;
  directoryPath: string | null;
  indexReady: boolean;
  startedAt: number;
  indexing: IndexingState;
  /** Cluster worker: every worker's latest memory, from the primary. */
  workers?: WorkerMemory[];
  /** Cluster worker with a search host: its state, from the primary. */
  searchHost?: SearchHostState;
  /** Cluster worker: the merge poller's state, from the primary (absent when it is off). */
  freshness?: Record<string, unknown>;
}

/** The search host as the primary supervises it. */
export interface SearchHostState {
  up: boolean;
  pid: number | null;
  /** Times the primary started it again after it exited. */
  restarts: number;
  /** Its latest stats (polled while it is up). */
  stats: SearchHostStats | null;
}

/** A search worker's process.memoryUsage(), in bytes. */
export interface WorkerMemory {
  pid: number;
  rss: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

/** Create a wired MCP Server instance (shared logic for stdio and HTTP sessions) */
function createMcpServerInstance(ctx: ServerContext) {
  const server = new Server(
    { name: 'code-search-mcp', version: PACKAGE_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  );

  const allTools = [
    ...registerSearchTools(),
    ...registerGraphTools(),
    ...registerProfileTools(),
    ...registerIndexTools(),
    ...registerFileTools(),
    ...registerGrepTools(),
    ...registerCommitTools(),
    ...registerLineHistoryTools(),
    ...registerPullRequestTools(),
  ];

  server.setRequestHandler('tools/list', async () => ({
    tools: allTools,
  }));

  server.setRequestHandler('tools/call', async (request, reqCtx) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    const searchResult = await handleSearchTool(name, args, ctx);
    if (searchResult) return searchResult;

    const graphResult = await handleGraphTool(name, args, ctx);
    if (graphResult) return graphResult;

    const profileResult = await handleProfileTool(name, args, ctx);
    if (profileResult) return profileResult;

    const indexResult = await handleIndexTool(name, args, ctx);
    if (indexResult) return indexResult;

    // The client's cancel or disconnect (the SDK aborts this signal when the
    // HTTP request closes) stops a file read or a grep, queued or running.
    const signal = reqCtx?.mcpReq?.signal;
    const fileResult = await handleFileTool(name, args, ctx, signal);
    if (fileResult) return fileResult;

    const grepResult = await handleGrepTool(name, args, ctx, signal);
    if (grepResult) return grepResult;

    const commitResult = await handleCommitTool(name, args, ctx, signal);
    if (commitResult) return commitResult;

    const lineHistoryResult = await handleLineHistoryTool(name, args, ctx, signal);
    if (lineHistoryResult) return lineHistoryResult;

    const pullRequestResult = await handlePullRequestTool(name, args, ctx, signal);
    if (pullRequestResult) return pullRequestResult;

    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  });

  const allResources = registerResources(ctx);

  server.setRequestHandler('resources/list', async () => ({
    resources: allResources,
  }));

  server.setRequestHandler('resources/templates/list', async () => ({
    resourceTemplates: registerResourceTemplates(),
  }));

  server.setRequestHandler('resources/read', async (request) => {
    return handleResource(request.params.uri, ctx);
  });

  return server;
}

export async function startServer(
  projectName: string,
  directoryPath: string | null,
  opts: { force?: boolean } = {},
): Promise<void> {
  const config = loadServerConfig();
  const reindexIntervalMs = config.__unified.indexing.reindexIntervalMs;

  const ctx: ServerContext = {
    projectName,
    directoryPath,
    indexReady: false,
    startedAt: Date.now(),
    indexing: newIndexingState(),
  };

  // Log resolved LLM configuration
  const llmInfo = config.llmMode === 'none'
    ? 'disabled (profiling + service mesh skipped)'
    : config.llmMode === 'api'
      ? `api → ${config.llmProvider}/${config.llmModel}${config.llmApiKey ? '' : ' (WARNING: no API key!)'}`
      : `cli → ${config.claudeBin}`;
  log.info(`LLM: ${llmInfo}`);

  // --- stdio: index first, then serve ---
  if (config.transport === 'stdio') {
    await autoIndex(ctx, { force: opts.force });
    const server = createMcpServerInstance(ctx);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log.info(`Server running for "${projectName}" (stdio)`);
    armScheduledReindex(ctx, reindexIntervalMs);
    return;
  }

  // --- HTTP: bind the port first, so /health and /ready answer while the
  // startup index runs (/ready is 503 until the index is servable) ---

  // ── Cluster mode (CODE_SEARCH_WORKERS > 1) ──────────────────────
  // The primary never serves HTTP: it forks N read-only workers that share
  // the listen port (by default the primary accepts each connection and hands
  // it to a worker) and it stays the SOLE WRITER — workers forward POST /index
  // here over IPC, mirror its indexing state, and ask it for rate-limit
  // decisions (one window for the whole server). Each index run is a child
  // process (index-child.ts), so a busy or killed run never stalls the
  // primary. A successful index fans a retriever-cache invalidate out to
  // every worker.
  const workerCount = parseWorkerCount();
  if (workerCount > 1 && cluster.isPrimary) {
    indexInChild = true;
    runClusterPrimary(ctx, workerCount);
    // A scheduled reindex also refreshes disk — workers must drop caches too.
    armScheduledReindex(ctx, reindexIntervalMs, () => broadcastInvalidate(ctx.projectName));
    startFreshness(ctx, () => broadcastInvalidate(ctx.projectName));
    if (await autoIndex(ctx, { force: opts.force })) broadcastInvalidate(ctx.projectName);
    return;
  }

  // Security: warn if auth=none with non-localhost binding
  if (config.authMode === 'none' && config.host !== '127.0.0.1' && config.host !== 'localhost') {
    log.warn(`WARNING: Auth is disabled but server binds to ${config.host}. Any machine on the network can access your code search API.`);
    log.warn(`Set CODE_SEARCH_AUTH_MODE=api-key or CODE_SEARCH_HOST=127.0.0.1 for security.`);
  }

  const isReadOnlyWorker = cluster.isWorker;
  if (isReadOnlyWorker) registerWorkerIpc(ctx);
  const rateLimiter = isReadOnlyWorker ? primaryRateLimiter : localRateLimiter;

  await startHttpTransport({
    config,
    createMcpServer: async () => ({
      server: createMcpServerInstance(ctx),
    }),
    onReady: (url) => {
      log.info(`Server running for "${projectName}" at ${url}/mcp`);
      log.info(`Health:  GET  ${url}/health`);
      log.info(`Status:  GET  ${url}/status`);
      log.info(`Index:   POST ${url}/index`);
      log.info(`Auth: ${config.authMode}`);
    },
    getHealth: () => ({
      project: ctx.projectName,
      indexReady: ctx.indexReady,
      indexing: ctx.indexing.status,
      uptime: Math.floor((Date.now() - ctx.startedAt) / 1000),
      transport: config.transport,
      authMode: config.authMode,
    }),
    getStatus: () => ({
      project: ctx.projectName,
      directoryPath: ctx.directoryPath,
      indexReady: ctx.indexReady,
      uptime: Math.floor((Date.now() - ctx.startedAt) / 1000),
      indexing: {
        ...ctx.indexing,
        elapsedMs: ctx.indexing.startedAt ? Date.now() - ctx.indexing.startedAt : null,
      },
      ...(isReadOnlyWorker ? { workers: ctx.workers ?? [] } : {}),
      ...(ctx.searchHost ? { searchHost: ctx.searchHost } : {}),
      ...((poller?.status() ?? ctx.freshness) ? { freshness: poller?.status() ?? ctx.freshness } : {}),
    }),
    getAdminStatus: async () => (sideIndexOn() ? { sideIndex: await sideIndexStatus(ctx.projectName, resolvedKnowledgeConfig()) } : {}),
    collectMetrics: async () => {
      if (ctx.searchHost) setSearchHostGauges(ctx.searchHost);
      await collectIndexMetrics(ctx.projectName, resolvedKnowledgeConfig(), ctx.indexing.lastSuccess);
    },
    onIndex: (body) =>
      isReadOnlyWorker ? forwardIndexToPrimary(body) : runAdminIndex(ctx, body),
    authorize: createProjectAuthorizer(ctx, config.dataDir, rateLimiter),
    rateLimiter,
  });

  // Scheduled reindex — never on a read-only worker (the cluster primary is
  // the sole writer and arms its own schedule).
  if (!isReadOnlyWorker) armScheduledReindex(ctx, reindexIntervalMs);
  if (!isReadOnlyWorker) startFreshness(ctx);
  await autoIndex(ctx, { readOnly: isReadOnlyWorker, force: opts.force });
}

/**
 * Refresh the index gauges at scrape time from the writer's blobs (in
 * cluster mode the HTTP workers are not the writer). The collector owns these
 * gauges: each scrape starts them empty, so a vanished blob or a repo that
 * left the index drops its series instead of reporting a stale value.
 */
export async function collectIndexMetrics(
  project: string,
  knowledgeConfig: KnowledgeConfig,
  lastSuccess: string | null = null,
): Promise<void> {
  const owned = [metrics.indexAge, metrics.indexChunks, metrics.vectorIndexUnindexedRows, metrics.vectorIndexGrowthRatio, metrics.sideQuarantinedRepos];
  let stats: { repos?: Array<{ name: string; chunkCount: number }>; lastIndexed?: string } | null;
  let health: Awaited<ReturnType<typeof readVectorIndexHealth>>;
  // An unreadable manifest leaves only the quarantine gauge unknown (unset).
  const quarantined = sideIndexOn() ? await quarantinedOrNull(project, knowledgeConfig) : null;
  try {
    const blobs = getBlobStore(project, knowledgeConfig);
    [stats, health] = await Promise.all([
      blobs.getJson<{ repos?: Array<{ name: string; chunkCount: number }>; lastIndexed?: string }>('index_stats.json'),
      readVectorIndexHealth(blobs),
    ]);
  } catch (err) {
    for (const g of owned) g.clear();
    throw err;
  }
  for (const g of owned) g.clear();
  const labels = { project };

  // The stats rollup only moves when an index changed something; this
  // process's own last success also counts a reindex that found nothing new.
  const lastMs = [stats?.lastIndexed, lastSuccess]
    .map((t) => (t ? Date.parse(t) : NaN))
    .filter((t) => Number.isFinite(t));
  if (lastMs.length) metrics.indexAge.set(Math.max(0, Math.round((Date.now() - Math.max(...lastMs)) / 1000)), labels);
  for (const r of stats?.repos ?? []) metrics.indexChunks.set(r.chunkCount, { project, repo: r.name });
  if (quarantined) metrics.sideQuarantinedRepos.set(quarantined.length, labels);

  if (health) {
    metrics.vectorIndexUnindexedRows.set(health.numUnindexedRows ?? 0, labels);
    if (health.trainedRows) metrics.vectorIndexGrowthRatio.set(health.rowsAddedSinceTrain / health.trainedRows, labels);
  }
}

/** The search host's gauges, from the state the primary sends. */
function setSearchHostGauges(host: SearchHostState): void {
  const g = searchHostGauges();
  for (const gauge of Object.values(g)) gauge.clear();
  g.up.set(host.up ? 1 : 0);
  g.restarts.set(host.restarts);
  const s = host.stats;
  if (!host.up || !s) return;
  g.inFlight.set(s.inFlight);
  g.queued.set(s.queued);
  g.queueWait.set(s.queueWaitMs.p50 / 1000, { quantile: '0.5' });
  g.queueWait.set(s.queueWaitMs.p95 / 1000, { quantile: '0.95' });
  g.cacheBytes.set(s.cache.sizeBytes);
  g.rss.set(s.memory.rss);
}

/** Arm the reindex schedule (`indexing.reindexIntervalMs`; 0 = off). */
function armScheduledReindex(ctx: ServerContext, intervalMs: number, onSuccess?: () => void): void {
  if (intervalMs > 0 && ctx.directoryPath) {
    log.info(`Auto-reindex every ${Math.round(intervalMs / 60_000)}m`);
    setInterval(async () => {
      if (!ctx.directoryPath || ctx.indexing.status === 'indexing') return;
      try {
        await trackedIndex(ctx, ctx.projectName, ctx.directoryPath, { label: 'auto-reindex' });
        onSuccess?.();
      } catch (err) {
        getComponentLogger('auto-reindex').error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, intervalMs).unref();
  }
}

/** Per-request /mcp authorization from the P8 registry entry of the served
 *  project (loaded once at boot): scopes + per-(identity, project) quota.
 *  No entry → nothing beyond authentication is enforced. */
function createProjectAuthorizer(
  ctx: ServerContext,
  dataDir: string,
  rateLimiter: RateLimiter,
): (identity: AuthIdentity) => Promise<AuthzDecision> {
  const projects = new ProjectRegistry(dataDir);
  projects.reload();
  return async (identity) => {
    const entry = projects.get(ctx.projectName);
    if (!entry) return { ok: true };
    if (!projectAccessAllowed(entry, identity.scopes)) {
      return { ok: false, status: 403, error: `Forbidden: project "${entry.name}" requires one of the scopes: ${entry.scopes.join(', ')}` };
    }
    const d = await rateLimiter(projectQuotaKey(entry, identity.subject), entry.quotas.maxQueriesPerMinute);
    if (!d.ok) {
      return {
        ok: false,
        status: 429,
        error: `Quota exceeded for project "${entry.name}": ${entry.quotas.maxQueriesPerMinute} requests/min`,
        retryAfterSec: d.retryAfterSec,
      };
    }
    return { ok: true };
  };
}

/** POST /index writer path — shared by the single-process server and the
 *  cluster primary (where it runs for requests forwarded from workers).
 *
 *  It (re)indexes the served project only, optionally from a new source path
 *  (which then becomes the project's directory for scheduled reindexes). A
 *  request naming another project is refused: the server serves exactly one
 *  project and must not silently switch to another. */
async function runAdminIndex(
  ctx: ServerContext,
  body: IndexRequestBody,
): Promise<Record<string, unknown>> {
  const project = body.project ?? ctx.projectName;
  if (project !== ctx.projectName) {
    throw new HttpError(400, `This server serves project "${ctx.projectName}"; POST /index only (re)indexes it. Index "${project}" with the code-search CLI or another server.`);
  }

  const dirPath = resolve(body.path);
  if (!existsSync(dirPath)) {
    throw new HttpError(400, `Path does not exist: ${dirPath}`);
  }

  const stats = await trackedIndex(ctx, project, dirPath, {
    force: body.force,
    label: 'admin-index',
  });
  ctx.directoryPath = dirPath;

  // indexFromPath returns the embed stage's stats; the cross-repo edge count
  // comes from the graph stage, recorded in the stats rollup.
  const rollup = await new KnowledgeIndexer().getStats(project, resolvedKnowledgeConfig());

  return {
    status: 'ok',
    project,
    path: dirPath,
    chunks: stats.totalChunks,
    repos: stats.repos.length,
    crossRepoEdges: rollup.crossRepoEdges,
    durationMs: stats.indexDurationMs,
  };
}

// ---------------------------------------------------------------------------
// Cluster mode — N read-only HTTP workers sharing the port, one writer primary
// ---------------------------------------------------------------------------

interface IndexRequestMsg {
  type: 'csm:index';
  id: number;
  body: IndexRequestBody;
}
interface IndexResultMsg {
  type: 'csm:index-result';
  id: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  status?: number;
}
interface InvalidateMsg {
  type: 'csm:invalidate';
  project: string;
}
interface WarmMsg {
  type: 'csm:warm';
  id: number;
  project: string;
}
interface WarmedMsg {
  type: 'csm:warmed';
  id: number;
}
interface StateMsg {
  type: 'csm:state';
  indexReady: boolean;
  directoryPath: string | null;
  indexing: IndexingState;
  workers: WorkerMemory[];
  searchHost?: SearchHostState;
  freshness?: Record<string, unknown>;
  /** The merge poller's metrics as /metrics text (the workers serve /metrics). */
  pollerMetrics?: string[];
}
interface MemoryMsg {
  type: 'csm:memory';
  memory: WorkerMemory;
}
interface RateRequestMsg {
  type: 'csm:rate';
  id: number;
  key: string;
  limit: number;
}
interface RateResultMsg extends RateDecision {
  type: 'csm:rate-result';
  id: number;
}
type PrimaryToWorker = IndexResultMsg | InvalidateMsg | WarmMsg | StateMsg | RateResultMsg;

function sendToWorker(w: import('node:cluster').Worker | undefined, msg: PrimaryToWorker): void {
  // The callback takes a failed write (EPIPE to a worker that just died), which
  // would otherwise be an 'error' event nothing listens to, and crash the primary.
  try { w?.send(msg, undefined, undefined, () => { /* worker died — respawn handles it */ }); } catch { /* worker died — respawn handles it */ }
}

/** Primary → all workers: the index is ready; then each worker swaps in a
 *  search for the new index, one at a time, serving the old one until then. */
function broadcastInvalidate(project: string): void {
  const msg: InvalidateMsg = { type: 'csm:invalidate', project };
  for (const w of Object.values(cluster.workers ?? {})) sendToWorker(w, msg);
  // The search host moves to the new index first, so the workers' rebuilt
  // searches read it.
  let refreshed: Promise<void> = Promise.resolve();
  if (searchHost) {
    log.info(`[swap] ${new Date().toISOString()} host refresh started`);
    refreshed = searchHost.refresh().then(() => log.info(`[swap] ${new Date().toISOString()} host refresh swapped`));
  }
  // One warm-up at a time: a new one starts when the last one has ended.
  warmQueue = warmQueue.then(() => refreshed).then(() => warmWorkersInTurn(project));
}

let warmQueue: Promise<void> = Promise.resolve();
let warmSeq = 0;
// Workers whose IPC handler is registered (they listen only after that).
const listeningWorkers = new WeakSet<import('node:cluster').Worker>();

/** Longest wait for one worker's rebuild before moving on to the next. */
const WARM_TIMEOUT_MS = 120_000;

/** Primary: each worker rebuilds its search, one at a time, so the first
 *  query after a reindex doesn't pay for it. One at a time because the first
 *  rebuild refreshes caches the workers share on disk (the query router's
 *  repo-profile embeddings, re-embedded when the repo set changed), which the
 *  next ones then just load instead of all re-embedding at once. */
async function warmWorkersInTurn(project: string): Promise<void> {
  for (const w of Object.values(cluster.workers ?? {})) {
    // A worker still starting up would drop the message (its handler isn't
    // registered yet); it builds its search on its first query instead.
    if (!w || w.isDead() || !listeningWorkers.has(w)) continue;
    const id = ++warmSeq;
    await new Promise<void>((done) => {
      const onMessage = (m: WarmedMsg) => {
        if (m?.type !== 'csm:warmed' || m.id !== id) return;
        log.info(`[swap] ${new Date().toISOString()} worker ${w!.id} warmed`);
        finish();
      };
      const timer = setTimeout(() => finish(), WARM_TIMEOUT_MS);
      function finish() {
        clearTimeout(timer);
        w!.off('message', onMessage);
        w!.off('exit', finish);
        done();
      }
      w.on('message', onMessage);
      w.once('exit', finish);
      sendToWorker(w, { type: 'csm:warm', id, project });
    });
  }
}

// ---------------------------------------------------------------------------
// Search host — CODE_SEARCH_SEARCH_HOST=1 in cluster mode: one process runs
// the workers' LanceDB reads (search-host.ts), so one cache serves them all.
// ---------------------------------------------------------------------------

/** Waits before restarting an exited search host, by restarts in a row. */
const SEARCH_HOST_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000];
/** A host that ran this long before exiting restarts after the first wait again. */
const SEARCH_HOST_STABLE_MS = 60_000;
/** How often the primary reads the host's stats for status and metrics. */
const SEARCH_HOST_STATS_MS = 5_000;
/** Stats requests in a row a running host may leave unanswered before the
 *  primary takes it for hung and kills it, to be restarted. */
const SEARCH_HOST_MISSED_STATS = 3;
/** Longest wait for the host to move to a new index after a run. */
const SEARCH_HOST_REFRESH_TIMEOUT_MS = 60_000;

/** The search host's environment: the primary's plus MALLOC_ARENA_MAX=8,
 *  unless the environment sets MALLOC_ARENA_MAX (then that value wins). With
 *  glibc's default (up to 8 arenas per core) the host's malloc keeps memory
 *  freed by LanceDB's many threads: a 200 MB cache host grew to ~5 GB RSS on
 *  Linux. 8 arenas kept it at ~1.3–1.5 GB at the default's latency; 4 were
 *  slower (p95 +70–257 ms from 8 concurrent searches). Only the host: the
 *  primary, the workers and the index child keep the environment as it is. */
export function searchHostEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, MALLOC_ARENA_MAX: env.MALLOC_ARENA_MAX ?? '8' };
}

/** The search host's KnowledgeConfig: CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES
 *  (bytes, parsed as CODE_SEARCH_STORAGE_CACHE_MAX_BYTES is) as its LanceDB
 *  cache budget in place of the shared one. Unset or not a positive number:
 *  `config` as it is. The index child and the workers keep the shared budget. */
export function searchHostConfig(config: KnowledgeConfig, env: NodeJS.ProcessEnv = process.env): KnowledgeConfig {
  const raw = env.CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES;
  const max = raw ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(max) || max <= 0) return config;
  const cache = { dir: join(tmpdir(), 'code-search-cache'), ...config.storage?.cache, maxBytes: max, mode: 'ram' as const };
  return { ...config, storage: { ...config.storage, cache } };
}

/** How many searches the host runs at once: CODE_SEARCH_SEARCH_HOST_MAX_QUERIES
 *  (default 32) in all, of which at most CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES
 *  (default 8) vector queries — the CPU-heavy part, so this is the semantic
 *  search ceiling (CPU-bound; it scales with core count). Raise it on a
 *  bigger machine, with UV_THREADPOOL_SIZE: LanceDB's async calls run on libuv's
 *  threadpool. Unset or not a positive integer: the default. A vector limit
 *  above the total is lowered to the total. */
export function searchHostLimits(env: NodeJS.ProcessEnv = process.env): { maxQueries: number; maxVectorQueries: number } {
  const int = (v: string | undefined, def: number) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isSafeInteger(n) && n > 0 ? n : def;
  };
  const maxQueries = int(env.CODE_SEARCH_SEARCH_HOST_MAX_QUERIES, 32);
  return { maxQueries, maxVectorQueries: Math.min(int(env.CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES, 8), maxQueries) };
}

/** The primary's supervisor of the search host (set when it runs one). */
let searchHost: { state: SearchHostState; refresh(): Promise<void>; stop(sig: NodeJS.Signals): void } | null = null;

/** Primary: fork the search host and keep it running — restarted when it
 *  exits, after 1, 2, 5, then 10 s while it keeps exiting. Workers reach it at
 *  `socketPath`; while it is down their searches wait for it (up to 10 s). */
function superviseSearchHost(socketPath: string): NonNullable<typeof searchHost> {
  const state: SearchHostState = { up: false, pid: null, restarts: 0, stats: null };
  let child: ChildProcess | null = null;
  let stopping = false;
  let attempt = -1;
  let seq = 0;
  let missed = 0;
  const waiting = new Map<number, (msg: SearchHostToPrimary | null) => void>();

  const start = () => {
    const startedAt = Date.now();
    missed = 0;
    const c = fork(fileURLToPath(new URL('./search-host.js', import.meta.url)), [], {
      serialization: 'advanced',
      execArgv: process.execArgv.filter((a) => !a.startsWith('--inspect')),
      env: searchHostEnv(),
    });
    child = c;
    state.pid = c.pid ?? null;
    const sendHost = (msg: PrimaryToSearchHost) => { try { c.send(msg); } catch { /* exiting — 'exit' follows */ } };
    c.on('message', (msg: SearchHostToPrimary) => {
      if (msg.type === 'ready') sendHost({ type: 'start', socketPath, config: searchHostConfig(resolvedKnowledgeConfig()), limits: searchHostLimits() });
      else if (msg.type === 'listening') {
        state.up = true;
        log.info(`Search host ${c.pid} serving the workers' searches at ${socketPath}`);
      } else {
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
      }
    });
    c.on('error', (err) => log.warn(`Search host: ${err.message}`));
    c.on('exit', (code, signal) => {
      child = null;
      state.up = false;
      state.pid = null;
      state.stats = null;
      for (const done of waiting.values()) done(null);
      waiting.clear();
      if (stopping) return;
      attempt = Date.now() - startedAt >= SEARCH_HOST_STABLE_MS ? 0 : attempt + 1;
      const delay = SEARCH_HOST_BACKOFF_MS[Math.min(attempt, SEARCH_HOST_BACKOFF_MS.length - 1)];
      log.warn(`Search host ${c.pid} exited (${signal ?? `exit code ${code}`}) — restarting in ${delay / 1000}s; searches wait for it`);
      setTimeout(() => {
        if (stopping) return;
        state.restarts++;
        start();
      }, delay);
    });
  };

  /** Asks the running host; null if it is down or doesn't answer in time. */
  const ask = (msg: { type: 'refresh' | 'stats' }, timeoutMs: number): Promise<SearchHostToPrimary | null> =>
    new Promise((resolveAsk) => {
      if (!child || !state.up) return resolveAsk(null);
      const id = ++seq;
      const timer = setTimeout(() => { waiting.delete(id); resolveAsk(null); }, timeoutMs);
      waiting.set(id, (reply) => { clearTimeout(timer); resolveAsk(reply); });
      try { child.send({ ...msg, id }); } catch { waiting.get(id)?.(null); waiting.delete(id); }
    });

  setInterval(async () => {
    const c = child;
    if (!c || !state.up) return;
    const reply = await ask({ type: 'stats' }, SEARCH_HOST_STATS_MS);
    if (reply?.type === 'stats') {
      state.stats = reply.stats;
      missed = 0;
    } else if (child === c && state.up && ++missed >= SEARCH_HOST_MISSED_STATS) {
      // Running but answering nothing (stopped, or its event loop blocked):
      // its searches would only time out. Killed, it restarts as on any exit.
      log.warn(`Search host ${c.pid} answered none of the last ${missed} stats requests — killing it; it restarts`);
      state.up = false;
      state.stats = null;
      c.kill('SIGKILL');
    }
  }, SEARCH_HOST_STATS_MS).unref();

  start();
  return {
    state,
    // A host that is down opens the latest index when it comes back.
    refresh: async () => { await ask({ type: 'refresh' }, SEARCH_HOST_REFRESH_TIMEOUT_MS); },
    stop: (sig) => {
      stopping = true;
      try { child?.kill(sig); } catch { /* already gone */ }
    },
  };
}

/** CODE_SEARCH_WORKERS — >1 enables cluster mode (capped at 16). */
function parseWorkerCount(): number {
  const n = parseInt(process.env.CODE_SEARCH_WORKERS ?? '', 10);
  return Number.isFinite(n) && n > 1 ? Math.min(n, 16) : 1;
}

/** Primary: fork workers, execute forwarded index requests as the sole
 *  writer, answer rate-limit checks from the one process-wide window, push
 *  its indexing state to the workers, respawn workers. */
function runClusterPrimary(ctx: ServerContext, workerCount: number): void {
  log.info(`Cluster primary ${process.pid}: forking ${workerCount} read-only workers (stateless MCP)`);
  let shuttingDown = false;

  // CODE_SEARCH_SEARCH_HOST=1: the host first; only the workers get its
  // socket (the primary and index runs keep their own LanceDB: the writer).
  let workerEnv: Record<string, string> | undefined;
  if (process.env.CODE_SEARCH_SEARCH_HOST === '1') {
    const socketPath = join(tmpdir(), `csm-search-${process.pid}.sock`);
    searchHost = superviseSearchHost(socketPath);
    workerEnv = { CODE_SEARCH_SEARCH_HOST_SOCKET: socketPath };
  }

  // Each worker's latest memory report, by cluster worker id.
  const workerMemory = new Map<number, WorkerMemory>();
  const stateMsg = (): StateMsg => ({
    type: 'csm:state',
    indexReady: ctx.indexReady,
    directoryPath: ctx.directoryPath,
    indexing: ctx.indexing,
    workers: [...workerMemory.values()],
    ...(searchHost ? { searchHost: searchHost.state } : {}),
    ...(poller ? { freshness: poller.status(), pollerMetrics: pollerMetricsText() } : {}),
  });
  // Mirror the writer's indexing state to the workers that answer /status,
  // /ready and /admin/api/status (polled — progress updates are frequent).
  let lastState = '';
  setInterval(() => {
    const msg = stateMsg();
    const json = JSON.stringify(msg);
    if (json === lastState) return;
    lastState = json;
    for (const w of Object.values(cluster.workers ?? {})) sendToWorker(w, msg);
  }, 250).unref();
  cluster.on('online', (worker) => sendToWorker(worker, stateMsg()));
  // grep_code's concurrency limit holds for the whole pool: the workers take their slots here.
  serveGrepPool();
  // The ref cache lives here: the workers lease checkouts of other refs over IPC.
  serveRefPool(localRefStore());
  cluster.on('listening', (worker) => listeningWorkers.add(worker));

  cluster.on('message', (worker, msg: IndexRequestMsg | RateRequestMsg | MemoryMsg) => {
    if (msg?.type === 'csm:memory') {
      workerMemory.set(worker.id, msg.memory);
      return;
    }
    if (msg?.type === 'csm:rate') {
      sendToWorker(worker, { type: 'csm:rate-result', id: msg.id, ...localRateHit(msg.key, msg.limit) });
      return;
    }
    if (msg?.type !== 'csm:index') return;
    void (async () => {
      try {
        const result = await runAdminIndex(ctx, msg.body);
        // Fresh index on disk → every worker drops its cached retriever
        broadcastInvalidate(ctx.projectName);
        sendToWorker(worker, { type: 'csm:index-result', id: msg.id, ok: true, result });
      } catch (err) {
        sendToWorker(worker, {
          type: 'csm:index-result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: err instanceof HttpError ? err.status : undefined,
        });
      }
    })();
  });

  cluster.on('exit', (worker, code, signal) => {
    workerMemory.delete(worker.id);
    if (shuttingDown) return;
    log.warn(`Worker ${worker.process.pid} exited (${signal ?? code}) — respawning`);
    cluster.fork(workerEnv);
  });

  const shutdown = (sig: NodeJS.Signals) => {
    shuttingDown = true;
    for (const w of Object.values(cluster.workers ?? {})) {
      try { w?.kill(sig); } catch { /* already gone */ }
    }
    try { activeIndexChild?.kill(sig); } catch { /* already gone */ }
    searchHost?.stop(sig);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  for (let i = 0; i < workerCount; i++) cluster.fork(workerEnv);
}

// Worker-side IPC: pending forwarded requests keyed by sequence id.
let ipcSeq = 0;
const pendingIndexRequests = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
const pendingRateRequests = new Map<number, (d: RateDecision) => void>();

/** Worker: forward a POST /index body to the primary and await its result. */
function forwardIndexToPrimary(body: IndexRequestBody): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!process.send) {
      rejectPromise(new Error('IPC channel unavailable — not a cluster worker'));
      return;
    }
    const id = ++ipcSeq;
    pendingIndexRequests.set(id, { resolve: resolvePromise, reject: rejectPromise });
    const msg: IndexRequestMsg = { type: 'csm:index', id, body };
    process.send(msg);
  });
}

/** Worker: rate-limit decisions come from the primary's window, so a limit
 *  is per server, not per worker. Falls back to this worker's own window if
 *  the primary doesn't answer within 2s. */
const primaryRateLimiter: RateLimiter = (key, limit) => new Promise((resolveP) => {
  if (!process.send || limit <= 0) {
    resolveP(localRateHit(key, limit));
    return;
  }
  const id = ++ipcSeq;
  const timer = setTimeout(() => {
    pendingRateRequests.delete(id);
    resolveP(localRateHit(key, limit));
  }, 2_000);
  pendingRateRequests.set(id, (d) => { clearTimeout(timer); resolveP(d); });
  const msg: RateRequestMsg = { type: 'csm:rate', id, key, limit };
  process.send(msg);
});

/** Worker: handle results, invalidate broadcasts, warm-ups and state from the primary. */
function registerWorkerIpc(ctx: ServerContext): void {
  process.on('message', (msg: PrimaryToWorker) => {
    if (msg?.type === 'csm:index-result') {
      const pending = pendingIndexRequests.get(msg.id);
      if (!pending) return;
      pendingIndexRequests.delete(msg.id);
      if (msg.ok) pending.resolve(msg.result ?? {});
      else pending.reject(new HttpError(msg.status ?? 500, msg.error ?? 'Index failed'));
    } else if (msg?.type === 'csm:rate-result') {
      const pending = pendingRateRequests.get(msg.id);
      pendingRateRequests.delete(msg.id);
      pending?.({ ok: msg.ok, retryAfterSec: msg.retryAfterSec });
    } else if (msg?.type === 'csm:invalidate') {
      // The search is swapped on this worker's warm-up, in turn, and keeps
      // serving until then; dropping it here held every worker's searches
      // for a rebuild at once.
      if (msg.project === ctx.projectName) ctx.indexReady = true;
    } else if (msg?.type === 'csm:warm') {
      const warmed: WarmedMsg = { type: 'csm:warmed', id: msg.id };
      void refreshRetriever(msg.project, resolvedKnowledgeConfig())
        .then(() => log.info('Search warmed after reindex'))
        .catch((err) => log.warn(`Search warm-up failed (the next query rebuilds): ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => { if (process.connected) process.send?.(warmed); });
    } else if (msg?.type === 'csm:state') {
      ctx.indexing = msg.indexing;
      ctx.directoryPath = msg.directoryPath;
      ctx.workers = msg.workers;
      ctx.searchHost = msg.searchHost;
      ctx.freshness = msg.freshness;
      if (msg.pollerMetrics) mirrorPollerMetrics(msg.pollerMetrics);
      // Readiness never regresses; the worker may have found the index on disk.
      ctx.indexReady = ctx.indexReady || msg.indexReady;
    }
  });
  // Orphaned worker (primary died) — exit; the container supervisor restarts.
  process.on('disconnect', () => process.exit(0));
  // This worker's memory, for every worker's status (via the primary).
  const reportMemory = () => {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    const msg: MemoryMsg = { type: 'csm:memory', memory: { pid: process.pid, rss, heapUsed, external, arrayBuffers } };
    if (process.connected) process.send?.(msg);
  };
  reportMemory();
  setInterval(reportMemory, WORKER_MEMORY_REPORT_MS).unref();
}

/** How often a worker reports its memory to the primary. */
const WORKER_MEMORY_REPORT_MS = 5_000;

// Cluster primary: index runs go to a child process (set in startServer).
let indexInChild = false;
let activeIndexChild: ChildProcess | null = null;

/** Cluster primary: one index run in a child process (index-child.ts), so its
 *  CPU and memory stay off the primary; progress comes back over IPC. A child
 *  that dies mid-run (say, killed for memory) fails only this run. */
function indexInChildProcess(
  project: string,
  dirPath: string,
  opts: NonNullable<Parameters<typeof indexFromPath>[2]>,
): ReturnType<typeof indexFromPath> {
  return new Promise((resolveRun, rejectRun) => {
    const child = fork(fileURLToPath(new URL('./index-child.js', import.meta.url)), [], {
      serialization: 'advanced',
      // A debugger flag would make the child claim the primary's inspector
      // port, or (--inspect-brk) wait for a debugger forever.
      execArgv: process.execArgv.filter((a) => !a.startsWith('--inspect')),
    });
    activeIndexChild = child;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      activeIndexChild = null;
      finish();
    };
    const run: IndexChildRun = {
      type: 'run', project, dirPath, force: opts.force, config: opts.config,
    };
    child.on('message', (msg: IndexChildMessage) => {
      if (msg.type === 'ready') child.send(run);
      else if (msg.type === 'progress') opts.onProgress?.(msg.message);
      else if (msg.type === 'detail') opts.onDetailedProgress?.(msg.progress);
      else if (msg.type === 'done') settle(() => resolveRun(msg.stats));
      else if (msg.type === 'error') {
        const err = new Error(msg.error);
        if (msg.stack) err.stack = msg.stack; // where it failed, in the child
        settle(() => rejectRun(err));
      }
    });
    child.on('error', (err) => settle(() => rejectRun(err)));
    // 'close' comes after the IPC channel drained, so a sent 'done' is never lost.
    child.on('close', (code, signal) => settle(() => rejectRun(new Error(
      `Indexer process died (${signal ?? `exit code ${code}`}) before finishing; the server keeps serving and the next run retries`))));
  });
}

/** Wrap an indexFromPath call with status tracking */
async function trackedIndex(
  ctx: ServerContext,
  project: string,
  dirPath: string,
  opts?: { force?: boolean; label?: string },
): Promise<{ totalChunks: number; repos: Array<{ name: string }>; crossRepoEdges: number; indexDurationMs: number }> {
  const label = opts?.label ?? 'index';
  const progressLog = getComponentLogger(label);

  // The one gate for every run (startup, schedule, POST /index): the check and
  // the status change below have no await between them, so two runs can never
  // both get through, e.g. a POST /index during the startup index's probes.
  if (ctx.indexing.status === 'indexing') {
    throw new HttpError(409, `Indexing already in progress (phase: ${ctx.indexing.phase}). Wait for it to complete or check GET /status.`);
  }

  ctx.indexing.status = 'indexing';
  ctx.indexing.phase = 'starting';
  ctx.indexing.message = `Starting ${label}...`;
  ctx.indexing.percent = 0;
  const startedAt = Date.now();
  ctx.indexing.startedAt = startedAt;
  ctx.indexing.error = null;
  let summary: RunSummary | null = null;
  indexScheduler?.onRunStart();

  try {
    // Explicit KnowledgeConfig from the unified resolver, so CODE_SEARCH_* env
    // vars / config file / CLI flags reach the indexer.
    const stats = await (indexInChild ? indexInChildProcess : indexFromPath)(project, dirPath, {
      force: opts?.force,
      config: resolvedKnowledgeConfig(),
      onProgress: (m) => {
        summary = parseRunSummary(m) ?? summary;
        ctx.indexing.message = m;
        // The side index's quarantine and systemic-failure lines start with WARN.
        if (m.startsWith('WARN ')) progressLog.warn(m.slice(5));
        else progressLog.info(m);
      },
      onDetailedProgress: (p) => {
        ctx.indexing.phase = p.phase;
        ctx.indexing.percent = p.percent;
        ctx.indexing.message = p.message;
      },
    });

    // Fresh data on disk → drop the cached retriever so the next query rebuilds
    // against the new index (otherwise the cache would serve pre-reindex results).
    try { await invalidateRetriever(project); } catch { /* non-fatal */ }

    ctx.indexReady = true;
    ctx.indexing.status = 'idle';
    ctx.indexing.phase = null;
    ctx.indexing.percent = 100;
    ctx.indexing.lastSuccess = new Date().toISOString();
    ctx.indexing.lastDurationMs = stats.indexDurationMs;
    ctx.indexing.message = `Completed: ${stats.totalChunks} chunks, ${stats.repos.length} repos in ${Math.round(stats.indexDurationMs / 1000)}s`;
    // A run that set repos aside: name them and their reasons in the failure entry (unknown if the manifest can't be read).
    const quarantined = (summary as RunSummary | null)?.quarantined ? await quarantinedOrNull(project, resolvedKnowledgeConfig()) : null;
    recordRunSuccess(ctx.indexing, summary, { label, durationMs: Date.now() - startedAt, quarantined });
    log.info(`[swap] ${new Date().toISOString()} index run done (${label})`);
    indexScheduler?.onRunEnd(true);

    return stats;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.indexing.status = 'error';
    ctx.indexing.error = msg;
    ctx.indexing.message = `Failed: ${msg}`;
    recordRunFailure(ctx.indexing, msg, Date.now() - startedAt);
    indexScheduler?.onRunEnd(false);
    throw err;
  }
}

/** Make the served project ready: load an existing index, or (writer only)
 *  build it — always rebuilt when `force`. Returns true when it built one. */
async function autoIndex(ctx: ServerContext, opts?: { readOnly?: boolean; force?: boolean }): Promise<boolean> {
  try {
    const rebuild = !!opts?.force && !opts.readOnly && !!ctx.directoryPath;
    const blobs = getBlobStore(ctx.projectName, resolvedKnowledgeConfig());
    // Remote backends: `lancedb` is NOT a blob key (vectors live in object
    // storage), so existence-of-lancedb can never turn a Mongo/S3 reader
    // ready. The writer's stats rollup is the cross-backend readiness signal —
    // its embeddingProvider is patched from 'pending' when embedding finishes,
    // i.e. exactly when search is servable.
    const stats = await blobs.getJson<{ embeddingProvider?: string }>('index_stats.json');
    const statsReady = !!stats && stats.embeddingProvider !== 'pending';
    // Legacy local layout (pre-rollup indexes): lancedb dir + system graph.
    const hasLanceDB = await blobs.exists('lancedb');
    const hasGraph = (await blobs.exists('system_graph.sqlite')) || (await blobs.exists('system_graph_v2.json'));

    if ((statsReady || (hasLanceDB && hasGraph)) && !rebuild) {
      ctx.indexReady = true;
      log.info(`Index loaded for "${ctx.projectName}"`);
      return false;
    }

    if (opts?.readOnly) {
      // Read-only cluster worker: the primary owns the initial index; this
      // worker turns ready on the primary's invalidate broadcast.
      log.info(`No index yet — read-only worker waiting for the writer`);
      return false;
    }

    if (!ctx.directoryPath) {
      log.warn(`No index found and no directory path — tools will return empty results`);
      return false;
    }

    // Build KB + Embed
    log.info(`${rebuild ? 'Forced re-index' : 'No index found'} — building from ${ctx.directoryPath}...`);
    await trackedIndex(ctx, ctx.projectName, ctx.directoryPath, { label: 'auto-index', force: rebuild });
    log.info(`Index ready.`);
    return true;
  } catch (err) {
    log.error(`Auto-index failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Freshness (all off by default): versioned clones' garbage
// collection (CODE_SEARCH_FRESH_CLONES=1), the merge poller
// (CODE_SEARCH_MERGE_POLL_SECONDS) and index on change
// (CODE_SEARCH_INDEX_ON_CHANGE_MINUTES). Only in the writer (the cluster
// primary, or a single HTTP process).
// ---------------------------------------------------------------------------

let poller: MergePoller | null = null;
let indexScheduler: IndexScheduler | null = null;

function startFreshness(ctx: ServerContext, onIndexed?: () => void, env: NodeJS.ProcessEnv = process.env): void {
  const fresh = env.CODE_SEARCH_FRESH_CLONES === '1';
  const pollRaw = env.CODE_SEARCH_MERGE_POLL_SECONDS;
  const pollS = Number(pollRaw);

  const sched = schedulerSettings(env);
  if (sched) {
    indexScheduler = new IndexScheduler({
      ...sched,
      // The clone root may not be known yet after a restart: no run until it is.
      isReady: () => ctx.indexReady && !!ctx.directoryPath,
      isIdle: () => ctx.indexing.status !== 'indexing',
      ...(sideIndexOn() ? { foldDue: () => sideIndexFoldDue(ctx.projectName, resolvedKnowledgeConfig()) } : {}),
      startRun: async () => {
        await trackedIndex(ctx, ctx.projectName, ctx.directoryPath!, { label: 'index-on-change' });
        onIndexed?.();
      },
      log: (line) => log.info(line),
    });
    indexScheduler.start();
  }

  if (pollRaw && !fresh) {
    log.warn('[poller] off: CODE_SEARCH_FRESH_CLONES is not 1');
  }
  if (!fresh) return;

  // Waits for the clone root (a POST /index may name it later).
  const whenRoot = (start: (root: string) => void): void => {
    if (ctx.directoryPath) { start(ctx.directoryPath); return; }
    const t = setInterval(() => { if (ctx.directoryPath) { clearInterval(t); start(ctx.directoryPath); } }, 15_000);
    t.unref();
  };

  if (pollRaw && Number.isFinite(pollS) && pollS > 0) {
    whenRoot((root) => {
      const zoektDir = env.CODE_SEARCH_ZOEKT_INDEX_DIR;
      const fileLimit = Number(env.CODE_SEARCH_ZOEKT_FILE_LIMIT);
      poller = new MergePoller({
        root,
        orgs: (env.INDEX_ORGS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
        intervalS: pollS,
        client: githubClient(),
        creds: githubCredentials(),
        serverUrl: (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, ''),
        zoekt: zoektDir ? {
          indexDir: zoektDir,
          addr: env.CODE_SEARCH_ZOEKT_ADDR || DEFAULT_ZOEKT_ADDR,
          fileLimit: Number.isSafeInteger(fileLimit) && fileLimit > 0 ? fileLimit : 2_097_152,
          bin: env.ZOEKT_BIN_DIR ? join(env.ZOEKT_BIN_DIR, 'zoekt-git-index') : 'zoekt-git-index',
        } : null,
        isIndexing: () => ctx.indexing.status === 'indexing',
        onSwap: () => indexScheduler?.markDirty(),
        log: (line) => log.info(line),
      });
      void poller.start().catch((err) => log.error(`[poller] could not start: ${err instanceof Error ? err.message : String(err)}`));
    });
    return;
  }
  if (pollRaw) log.warn(`[poller] off: CODE_SEARCH_MERGE_POLL_SECONDS=${pollRaw} is not a positive number`);

  // No poller: versions the sync retires are still collected.
  whenRoot((root) => {
    const t = setInterval(() => {
      void gcVersions(root, { indexing: () => ctx.indexing.status === 'indexing', log: (line) => log.info(line) })
        .catch((err) => log.warn(`[gc] failed: ${err instanceof Error ? err.message : String(err)}`));
    }, FRESH_LIMITS.gcEveryMs);
    t.unref();
  });
}
