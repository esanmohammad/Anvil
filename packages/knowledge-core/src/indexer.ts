import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';

import type { FileIndexEntry } from '@esankhan3/anvil-knowledge-core';
import { EmbeddingContentBlockedError, createEmbeddingProvider, embedSkippingBlocked } from '@esankhan3/anvil-knowledge-core';
import { resolveStorage, invalidateGraphStores } from './storage/resolve.js';
import type { BlobStorePort, StorageBundle } from './storage/ports.js';
import { calibratedNprobes, calibrationKey, maintainVectorIndex, readVectorIndexHealth } from './vector-index-maintenance.js';
import { contentHash, splitIdentifiers } from './vector-store.js';
import { cosineSimilarity } from './query-router.js';
import { FsBlobStore } from './storage/fs-blob-store.js';
import { traceMemory } from './memory-trace.js';
import { writeWarmupSet } from './warmup-set.js';
import type { OptimizeStats, VectorStore } from './vector-store.js';
import { ProjectGraphBuilder } from '@esankhan3/anvil-knowledge-core';
import { correlateCrossRepoEdges, CROSS_REPO_SIGNALS_VERSION } from './cross-repo-detector.js';
import { getWorkingTreeStateAsync, sameWorkingTreeState } from './git-diff.js';
import type { WorkingTreeState } from './git-diff.js';
import type { CrossRepoSignals } from './cross-repo-detector.js';
import { HybridRetriever, AUTO_ROUTE_REPOS } from './retriever.js';
import { loadKnowledgeConfig, getKnowledgeBasePath } from '@esankhan3/anvil-knowledge-core';
import type { KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk, IndexStats, WorkspaceMap, GraphifyOutput } from '@esankhan3/anvil-knowledge-core';
import { profileProject, loadAllProfiles } from '@esankhan3/anvil-knowledge-core';
import { inferServiceMesh } from '@esankhan3/anvil-knowledge-core';
import { CHUNK_ID_VERSION } from './chunker.js';
import { SOURCE_SET_VERSION } from './file-walker.js';
import { createQueryRouter } from '@esankhan3/anvil-knowledge-core';
import { iterateChunksFile } from './chunks-io.js';
import {
  EMBED_PENDING_KEY, LEGACY_CHUNKS_KEY, indexedRepoNames, iterateRepoChunks, readEmbedPending, repoChunksKey, splitLegacyChunks,
} from './repo-chunks.js';
import type { EmbedPending, RepoChunkTotals } from './repo-chunks.js';
import { writeSystemGraphSqlite, createSystemGraphSqliteWriter, openSystemGraphSqliteUpdater } from './graph-store.js';
import type { SystemGraphSqliteUpdater } from './graph-store.js';
import { resolveIndexConcurrency, runReposPooled } from './index-pool.js';
import { processRepoPipeline, getRepoSha, getRepoShaAsync, getRemoteShaAsync, readRepoIndexMeta } from './repo-pipeline.js';
import type { RepoJob, RepoResult, RepoIndexMeta } from './repo-pipeline.js';
import { putJsonAtomically, sideIndexOn } from './side-index/manifest.js';
import { retireSideIndexIfPresent, runSideIndex } from './side-index/side-run.js';
import type { SideRunOutcome } from './side-index/side-run.js';
import { bindReader, currentSnapshot, snapshotFingerprint } from './side-index/snapshot.js';

// ---------------------------------------------------------------------------
// SHA-based staleness detection
// ---------------------------------------------------------------------------

// RepoIndexMeta, getRepoSha, readRepoIndexMeta moved to repo-pipeline.ts (shared
// with the worker). writeRepoIndexMeta stays here — only buildKB writes meta.
// Routed through BlobStorePort (P0c); putJson pretty-prints, byte-identical to
// the prior JSON.stringify(meta, null, 2).
async function writeRepoIndexMeta(blobs: BlobStorePort, repoName: string, meta: RepoIndexMeta): Promise<void> {
  await blobs.putJson(`${repoName}/index_meta.json`, meta);
}

/**
 * Merge shards (+ chunks carried forward from a previous chunk file) into the
 * chunk file at `chunksKey`, streaming: one chunk at a time plus a Set of ids.
 * Every repo keeps its own copy of shared code — identical code in two repos
 * is two searchable, separately-scoped chunks.
 */
async function mergeShardsToChunks(
  shardPaths: string[],
  blobs: BlobStorePort,
  chunksKey: string,
  /** Local NDJSON copy of the PREVIOUS chunk file + which of its chunks to
   *  keep. Absent when the shards are complete. */
  carryForward?: { prevPath: string; keep: (c: CodeChunk) => boolean },
): Promise<{ kept: number; tokens: number }> {
  // Shards are transient local scratch — read raw. Chunks stream straight into
  // the durable chunks blob via putNdjson; counts are tallied inside the
  // generator and read back after putNdjson drains it. Fresh shards stream
  // FIRST so a re-chunked chunk wins over a carried-forward one with its id.
  const seen = new Set<string>();
  let kept = 0, tokens = 0;
  async function* merged(): AsyncGenerator<CodeChunk> {
    const sources: Array<{ path: string; keep: (c: CodeChunk) => boolean }> =
      shardPaths.filter((sp) => existsSync(sp)).map((sp) => ({ path: sp, keep: () => true }));
    if (carryForward && existsSync(carryForward.prevPath)) sources.push({ path: carryForward.prevPath, keep: carryForward.keep });
    for (const { path, keep } of sources) {
      for await (const c of iterateChunksFile(path)) {
        if (!keep(c) || seen.has(c.id)) continue;
        seen.add(c.id);
        kept++;
        tokens += c.tokens;
        yield c;
      }
    }
  }
  await blobs.putNdjson(chunksKey, merged());
  return { kept, tokens };
}

// ---------------------------------------------------------------------------
// Progress reporting
// ---------------------------------------------------------------------------

export interface IndexProgress {
  phase: 'profiling' | 'chunking' | 'dedup' | 'embedding' | 'graphing' | 'storing' | 'service-mesh' | 'done';
  message: string;
  /** 0-100 */
  percent: number;
  /** Estimated seconds remaining, -1 if unknown */
  etaSeconds: number;
  chunksTotal?: number;
  chunksProcessed?: number;
  reposTotal?: number;
  reposProcessed?: number;
  skippedRepos?: string[];
}

// ---------------------------------------------------------------------------
// Knowledge Indexer
// ---------------------------------------------------------------------------

export interface BuildKBResult {
  project: string;
  repos: Array<{ name: string; chunkCount: number; language: string }>;
  totalChunks: number;
  totalTokens: number;
  crossRepoEdges: number;
  durationMs: number;
  /** Project directory: each repo's chunks are in `<chunksPath>/<repo>/chunks.ndjson`, ready for embedding. */
  chunksPath: string;
}

/** One index run's counters, for the summary line logged at the end of embedChunks. */
interface RunTrace {
  label: string;
  start: number;
  changedRepos: number;
  bumps: number;
}

export class KnowledgeIndexer {
  private run: RunTrace | null = null;

  // ---------------------------------------------------------------------------
  // BUILD KB — fast, static, no embedding. Profiles + chunks + graphs + edges.
  // ---------------------------------------------------------------------------

  async buildKB(
    project: string,
    repos: Array<{ name: string; path: string; language: string; cloneUrl?: string }>,
    config: KnowledgeConfig,
    opts?: {
      onProgress?: (msg: string) => void;
      onDetailedProgress?: (progress: IndexProgress) => void;
      force?: boolean;
    },
  ): Promise<BuildKBResult> {
    const log = opts?.onProgress ?? (() => {});
    const report = opts?.onDetailedProgress ?? (() => {});
    const startTime = Date.now();
    const run: RunTrace = { label: project, start: startTime, changedRepos: 0, bumps: 0 };
    this.run = run;
    const storage = resolveStorage(project, config);
    const basePath = storage.basePath;
    mkdirSync(basePath, { recursive: true });

    // 1. Determine which repos need re-indexing (SHA check)
    const reposToIndex: typeof repos = [];
    const skippedRepos: string[] = [];
    const skippedMeta = new Map<string, RepoIndexMeta>();

    // Is each repo unchanged since the last index? A check is a few git
    // processes (~0.2 s for the working-tree listings on a large checkout), so
    // checks run concurrently — sequentially they cost ~0.2 s × repos on every
    // cycle, a minute at a few hundred repos, even when nothing changed.
    // Each repo's commit as read from the path this run pinned (run_pins.json).
    const pins = new Map<string, string>();
    const checkRepo = async (repo: (typeof repos)[number]): Promise<{ meta: RepoIndexMeta; sha: string; hasArtifacts: boolean; sourceSetOnly: boolean } | null> => {
      // Remote repos: compare the ls-remote HEAD sha — unchanged repos never clone.
      const [currentSha, meta] = await Promise.all([
        repo.cloneUrl ? getRemoteShaAsync(repo.cloneUrl) : getRepoShaAsync(repo.path),
        readRepoIndexMeta(basePath, repo.name, storage.blobs),
      ]);
      if (currentSha) pins.set(repo.name, currentSha);
      if (!meta || !currentSha || meta.lastIndexedSha !== currentSha) return null;
      // Unchanged = same HEAD AND (local checkouts) the same uncommitted edits
      // as last indexed — saved-but-uncommitted work must still be picked up.
      if (!repo.cloneUrl && !sameWorkingTreeState(meta.workingTree ?? {}, await getWorkingTreeStateAsync(repo.path))) {
        return null;
      }
      // A skipped repo is served entirely from its stored artifacts (graph +
      // cross-repo signals + chunks carried forward) — no clone, no AST
      // re-parse. An index whose signals are missing or in an older format,
      // or whose chunks use an older id scheme, must be re-indexed once.
      const signals = await storage.blobs
        .getJson<CrossRepoSignals>(`${repo.name}/signals.json`)
        .catch(() => null);
      // Indexed under another set of indexable files: one full walk picks up
      // files that became indexable without being edited (SOURCE_SET_VERSION).
      const artifactsCurrent =
        meta.chunkIdVersion === CHUNK_ID_VERSION &&
        (await storage.blobs.exists(`${repo.name}/graph.json`)) &&
        signals?.version === CROSS_REPO_SIGNALS_VERSION;
      const sourceSetCurrent = (meta.sourceSetVersion ?? 1) === SOURCE_SET_VERSION;
      return { meta, sha: currentSha, hasArtifacts: artifactsCurrent && sourceSetCurrent, sourceSetOnly: artifactsCurrent && !sourceSetCurrent };
    };
    const checks = await traceMemory('repo checks', log, async () => opts?.force
      ? await runReposPooled(repos, {
          concurrency: resolveIndexConcurrency(repos.length),
          workerUrl: null,
          inThread: async (repo): Promise<null> => {
            const sha = repo.cloneUrl ? null : await getRepoShaAsync(repo.path);
            if (sha) pins.set(repo.name, sha);
            return null;
          },
          toMessage: () => null,
        })
      : await runReposPooled(repos, {
          concurrency: resolveIndexConcurrency(repos.length),
          workerUrl: null,
          inThread: checkRepo,
          toMessage: () => null,
        }));
    try {
      await storage.blobs.putJson('run_pins.json', { startedAt: new Date(startTime).toISOString(), pins: Object.fromEntries(pins) });
    } catch (err) {
      log(`Warning: could not write run_pins.json: ${err instanceof Error ? err.message : String(err)}`);
    }
    repos.forEach((repo, i) => {
      const check = checks[i];
      if (check?.hasArtifacts) {
        skippedRepos.push(repo.name);
        skippedMeta.set(repo.name, check.meta);
        log(`Skipping ${repo.name} — unchanged (${check.sha.slice(0, 7)})`);
      } else {
        reposToIndex.push(repo);
        if (check?.sourceSetOnly) log(`Re-indexing ${repo.name} — indexable file types changed (source set v${check.meta.sourceSetVersion ?? 1} → v${SOURCE_SET_VERSION}): one full walk for newly indexable files`);
        else if (check) log(`Re-indexing ${repo.name} — unchanged but stored graph/signals missing or outdated (pre-upgrade index)`);
      }
    });

    // Repos the last cycle indexed that are no longer in the workspace: their
    // per-repo artifacts (chunk file included) are deleted below and
    // embedChunks deletes their rows — so this cycle isn't a no-op.
    const currentRepoNames = new Set(repos.map((r) => r.name));
    const prevStats = await storage.blobs
      .getJson<{ repos?: Array<{ name: string; chunkCount?: number; chunkTokens?: number }>; crossRepoEdges?: number }>('index_stats.json')
      .catch(() => null);
    const removedRepos = (prevStats?.repos ?? [])
      .map((r) => r.name)
      .filter((n) => n && n !== '.' && n !== '..' && !/[\\/]/.test(n) && !currentRepoNames.has(n));

    run.changedRepos = reposToIndex.length;

    if (reposToIndex.length === 0 && removedRepos.length === 0) {
      log('All repos up to date — nothing to build.');
      report({ phase: 'done', message: 'All repos up to date', percent: 100, etaSeconds: 0, skippedRepos });
      return { project, repos: [], totalChunks: 0, totalTokens: 0, crossRepoEdges: prevStats?.crossRepoEdges ?? 0, durationMs: 0, chunksPath: basePath };
    }

    // 2. LLM Repo Profiling (WS-1) — skipped if LLM_MODE=none
    const { isLlmAvailable } = await import('./claude-runner.js');
    if (isLlmAvailable()) {
      report({ phase: 'profiling', message: `Profiling ${repos.length} repos with LLM...`, percent: 3, etaSeconds: -1, reposTotal: repos.length, reposProcessed: 0 });
      log(`Profiling ${repos.length} repos with LLM...`);
      try {
        const profiles = await traceMemory('profiling', log, () => profileProject(project, repos, {
          force: opts?.force,
          config,
          onProgress: (m) => {
            log(m);
            report({ phase: 'profiling', message: m, percent: 5, etaSeconds: -1 });
          },
        }));
        log(`Profiled ${profiles.length} repos`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log(`Warning: Repo profiling skipped: ${errMsg}`);
        report({ phase: 'profiling', message: `Profiling skipped: ${errMsg.slice(0, 100)}`, percent: 8, etaSeconds: -1 });
      }
    } else {
      log('LLM profiling disabled (CODE_SEARCH_LLM_MODE=none) — skipping');
      report({ phase: 'profiling', message: 'Skipped (LLM disabled)', percent: 8, etaSeconds: -1 });
    }

    // 3. Chunk repos — use git diff for incremental detection
    report({ phase: 'chunking', message: `Chunking ${reposToIndex.length} repos...`, percent: 10, etaSeconds: -1, reposTotal: repos.length, reposProcessed: skippedRepos.length, skippedRepos });
    log(`Chunking ${reposToIndex.length} repos (${skippedRepos.length} skipped — unchanged)...`);
    // Process each repo (chunk + AST graph + workspace) through a persistent
    // worker pool across cores — the CPU-bound bottleneck. Each repo streams its
    // chunks to a per-repo shard on disk and returns only its (small) graph +
    // metadata, so the main thread never accumulates the whole corpus (bounded
    // memory). Concurrency is adaptive; a worker failure falls back to in-thread.
    const repoStats: Array<{ name: string; chunkCount: number; language: string }> = [];
    const repoChunkResults = new Map<string, { changedFiles: string[]; deletedFiles: string[]; fileIndex: Record<string, FileIndexEntry>; sha: string | null; shardComplete: boolean; shardPath: string | null; workingTree: WorkingTreeState }>();
    const workspaceMaps = new Map<string, WorkspaceMap>();
    const shardPaths: string[] = [];
    // System graph: stream per-repo nodes/edges straight to SQLite as repos
    // finish — never assemble the full graphology graph (~5GB at org scale, the
    // last unbounded structure). Fall back to the in-memory builder only when no
    // sqlite driver is available (small/local indexes; also gives the JSON
    // fallback + community detection that the streamed path drops as unused).
    // An existing current-schema file is updated in place instead: only the
    // re-indexed and removed repos' nodes/edges and the cross-repo edge set
    // change, in one transaction readers don't see until it commits — so the
    // graph's cost tracks the change, not the corpus. Forced runs rebuild; a
    // failed update falls back to a rebuild from the stored per-repo graphs.
    let graphUpdater: SystemGraphSqliteUpdater | null = opts?.force ? null : await traceMemory('graph update (open)', log, () => openSystemGraphSqliteUpdater(basePath));
    let graphUpdateFailed = false;
    const graphUpdateFailure = (e: unknown) => {
      if (!graphUpdateFailed) log(`Warning: in-place graph update failed (${e instanceof Error ? e.message : e}); rebuilding the system graph`);
      graphUpdateFailed = true;
    };
    if (graphUpdater) {
      try { graphUpdater.removeRepos([...reposToIndex.map((r) => r.name), ...removedRepos]); } catch (e) { graphUpdateFailure(e); }
    }
    let graphWriter = graphUpdater ? null : await createSystemGraphSqliteWriter(basePath);
    const graphBuilder = graphUpdater || graphWriter ? null : new ProjectGraphBuilder();
    if (graphBuilder) await graphBuilder.init();
    const addRepoGraph = (name: string, g: GraphifyOutput): void => {
      if (graphUpdater) {
        if (!graphUpdateFailed) try { graphUpdater.addRepoGraph(name, g); } catch (e) { graphUpdateFailure(e); }
      } else if (graphWriter) graphWriter.addRepoGraph(name, g);
      else graphBuilder!.addRepoGraph(name, g);
    };
    // Detector + service-mesh edges; the updater takes the complete set at once.
    const allCrossEdges: Parameters<SystemGraphSqliteUpdater['replaceCrossRepoEdges']>[0] = [];

    // Only changed repos get jobs — skipped repos are served from their stored
    // graph.json/signals.json below, so they are never cloned or re-parsed.
    // This is what makes a partial cycle O(changed), not O(org).
    const jobs: RepoJob[] = reposToIndex.map((r) => ({
      repoName: r.name,
      repoPath: r.path,
      language: r.language,
      basePath,
      project,
      chunking: config.chunking,
      doChunk: true,
      force: !!opts?.force,
      storage: config.storage,
      cloneUrl: r.cloneUrl,
    }));
    const concurrency = resolveIndexConcurrency(jobs.length);
    const workerUrl = concurrency > 1 ? new URL('./index-worker.js', import.meta.url) : null;
    log(`Processing ${jobs.length} repos (chunk + AST) — concurrency ${concurrency}${workerUrl ? ' (workers)' : ' (in-thread)'}, ${skippedRepos.length} skipped`);
    report({ phase: 'chunking', message: `Chunking + graphing ${jobs.length} repos (×${concurrency})...`, percent: 15, etaSeconds: -1, reposTotal: repos.length, reposProcessed: 0, skippedRepos });

    let processed = 0;
    await traceMemory('chunk and AST', log, () => runReposPooled<RepoJob, RepoResult>(jobs, {
      concurrency,
      workerUrl,
      log,
      inThread: (job) => processRepoPipeline(job),
      toMessage: (job) => job,
      onResult: (res) => {
        if (res.graph) {
          try {
            addRepoGraph(res.repoName, res.graph);
          } catch (e) { log(`Warning: addRepoGraph failed for ${res.repoName}: ${e}`); }
        }
        if (res.workspaceMap && res.workspaceMap.packages.length > 0) workspaceMaps.set(res.repoName, res.workspaceMap);
        repoStats.push({ name: res.repoName, chunkCount: res.chunkCount, language: res.language });
        if (res.chunked) {
          repoChunkResults.set(res.repoName, { changedFiles: res.changedFiles, deletedFiles: res.deletedFiles, fileIndex: res.fileIndex ?? {}, sha: res.sha, shardComplete: res.shardComplete, shardPath: res.shardPath, workingTree: res.workingTree });
          if (res.shardPath) shardPaths.push(res.shardPath);
        }
        processed++;
        if (processed % 10 === 0 || processed === jobs.length) {
          report({ phase: 'graphing', message: `Processed ${processed}/${jobs.length} repos`, percent: Math.round(15 + (processed / jobs.length) * 50), etaSeconds: -1 });
        }
      },
    }));
    // Skipped repos: their per-repo graphs were persisted when they were last
    // indexed — a rebuild streams each into the system-graph writer (one at a
    // time, the graph never accumulates); an in-place update already has them.
    // Either way, rehydrate the persisted workspace packages for cross-repo
    // correlation. No clone, no AST parse.
    for (const name of skippedRepos) {
      const meta = skippedMeta.get(name);
      repoStats.push({ name, chunkCount: meta?.chunkCount ?? 0, language: '' });
      if (!graphUpdater) {
        try {
          const g = await storage.blobs.getJson<GraphifyOutput>(`${name}/graph.json`);
          if (g) addRepoGraph(name, g);
        } catch (e) { log(`Warning: stored graph load failed for ${name}: ${e}`); }
      }
      if (meta?.workspacePackages?.length) {
        workspaceMaps.set(name, {
          repoPath: '',
          packages: meta.workspacePackages,
          nameToPackage: new Map(meta.workspacePackages.map((pkg) => [pkg.name, pkg])),
          pathAliases: new Map(),
        });
      }
    }

    // Write each re-chunked repo's chunk file (<repo>/chunks.ndjson) from its
    // shard, so a cycle's chunk I/O covers the repos that changed; skipped
    // repos keep their files untouched. A partial shard (incremental re-chunk)
    // holds only the changed files: the repo's previous chunks of files it
    // still has and didn't re-chunk are carried forward from its own file.
    report({ phase: 'dedup', message: 'Writing chunk files...', percent: 68, etaSeconds: -1 });
    const chunksPath = basePath;
    const fullyRechunked = new Set(
      [...repoChunkResults.entries()].filter(([, r]) => r.shardComplete).map(([name]) => name),
    );
    // An index from before per-repo files: split the legacy project-wide file
    // once for every repo whose previous chunks this cycle keeps.
    const needPrevious = new Set<string>();
    for (const r of repos) {
      if (!fullyRechunked.has(r.name) && !(await storage.blobs.exists(repoChunksKey(r.name)))) needPrevious.add(r.name);
    }
    const legacyTotals = await splitLegacyChunks(storage.blobs, basePath, needPrevious);
    if (legacyTotals.size > 0) log(`Split ${legacyTotals.size} repos out of the project-wide ${LEGACY_CHUNKS_KEY}`);
    const repoTotals = new Map<string, RepoChunkTotals>();
    await traceMemory('save chunks', log, async () => {
      for (const [name, r] of repoChunkResults) {
        let carryForward: { prevPath: string; keep: (c: CodeChunk) => boolean } | undefined;
        if (!r.shardComplete && (await storage.blobs.exists(repoChunksKey(name)))) {
          // Pull the previous file to local scratch first — putNdjson overwrites
          // the blob (Mongo deletes the GridFS file before upload), so reading
          // and writing the same key concurrently would corrupt or truncate it.
          const prevPath = join(basePath, name, 'chunks.prev.ndjson');
          mkdirSync(join(basePath, name), { recursive: true });
          await storage.blobs.getBytes(repoChunksKey(name), { toFile: prevPath });
          const changed = new Set(r.changedFiles);
          carryForward = { prevPath, keep: (c) => c.filePath in r.fileIndex && !changed.has(c.filePath) };
        }
        const merged = await mergeShardsToChunks(r.shardPath ? [r.shardPath] : [], storage.blobs, repoChunksKey(name), carryForward);
        if (carryForward) { try { rmSync(carryForward.prevPath, { force: true }); } catch { /* scratch */ } }
        repoTotals.set(name, { chunks: merged.kept, tokens: merged.tokens });
      }
      for (const sp of shardPaths) { try { rmSync(sp, { force: true }); } catch { /* ok */ } }
    });
    // Every current repo has its own file now; the legacy one is no longer read.
    if (await storage.blobs.exists(LEGACY_CHUNKS_KEY)) {
      let allSplit = true;
      for (const r of repos) if (!(await storage.blobs.exists(repoChunksKey(r.name)))) { allSplit = false; break; }
      if (allSplit) await storage.blobs.delete(LEGACY_CHUNKS_KEY);
    }
    // Repos not re-chunked this cycle keep the totals they had.
    const prevRepoStats = new Map((prevStats?.repos ?? []).map((r) => [r.name, r]));
    for (const r of repos) {
      if (repoTotals.has(r.name)) continue;
      const prev = prevRepoStats.get(r.name);
      repoTotals.set(r.name, legacyTotals.get(r.name)
        ?? { chunks: prev?.chunkCount ?? skippedMeta.get(r.name)?.chunkCount ?? 0, tokens: prev?.chunkTokens ?? 0 });
    }
    let mergedChunkCount = 0;
    let mergedTokenSum = 0;
    for (const t of repoTotals.values()) { mergedChunkCount += t.chunks; mergedTokenSum += t.tokens; }
    log(`Saved chunks of ${repoChunkResults.size} repos (${mergedChunkCount} chunks in the index)`);

    // 7. Detect cross-repo edges (14 strategies) — correlated from the
    // per-repo signals persisted at index time. In the bounded-scratch writer
    // the clones are already discarded (and skipped repos were never cloned),
    // so the join runs on stored signals, not working trees.
    report({ phase: 'graphing', message: 'Detecting cross-repo edges...', percent: 70, etaSeconds: -1 });
    let crossRepoEdgeCount = 0;
    const hasWorkspaces = workspaceMaps.size > 0;
    await traceMemory('cross-repo edges', log, async () => {
      if (repos.length > 1 || hasWorkspaces) {
        const signalsMap = new Map<string, CrossRepoSignals>();
        for (const r of repos) {
          try {
            const sig = await storage.blobs.getJson<CrossRepoSignals>(`${r.name}/signals.json`);
            if (sig) signalsMap.set(r.name, sig);
          } catch { /* a repo without signals just contributes no edges this cycle */ }
        }
        const crossEdges = correlateCrossRepoEdges(signalsMap, workspaceMaps);
        for (const e of crossEdges) allCrossEdges.push(e); // spread overflows the stack past ~100k edges
        if (graphWriter) graphWriter.addCrossRepoEdges(crossEdges);
        else if (graphBuilder) graphBuilder.addCrossRepoEdges(crossEdges);
        crossRepoEdgeCount = crossEdges.length;
        log(`Detected ${crossEdges.length} cross-repo edges (signals from ${signalsMap.size}/${repos.length} repos)`);
      }
    });

    // 8. LLM Service Mesh Inference (WS-2) — skipped if LLM_MODE=none
    await traceMemory('service mesh', log, async () => {
      if (isLlmAvailable()) {
        report({ phase: 'service-mesh', message: 'Inferring service mesh from profiles...', percent: 80, etaSeconds: -1 });
        try {
          const profiles = await loadAllProfiles(project, config);
          if (profiles.length > 0) {
            log(`Inferring service mesh from ${profiles.length} profiles...`);
            const meshEdges = await inferServiceMesh(profiles, {
              onProgress: (m) => {
                log(m);
                report({ phase: 'service-mesh', message: m, percent: 82, etaSeconds: -1 });
              },
              knownEdges: allCrossEdges, // the code-signal edges above
              blobs: storage.blobs,
            });
            if (meshEdges.length > 0) {
              for (const e of meshEdges) allCrossEdges.push(e);
              if (graphWriter) graphWriter.addCrossRepoEdges(meshEdges);
              else if (graphBuilder) graphBuilder.addCrossRepoEdges(meshEdges);
              crossRepoEdgeCount += meshEdges.length;
              log(`Service mesh: ${meshEdges.length} edges inferred`);
            }
          } else {
            log('No profiles found — skipping service mesh inference');
          }
        } catch (err) {
          log(`Warning: Service mesh inference failed (non-fatal): ${err}`);
        }
      } else {
        log('LLM service mesh inference disabled — skipping');
        report({ phase: 'service-mesh', message: 'Skipped (LLM disabled)', percent: 85, etaSeconds: -1 });
      }
    });

    // 9. Persist the system graph, with the commit each repo's graph is at
    // (repo_commits, in the graph's own transaction): re-indexed repos at the
    // commit this run chunked, skipped ones at the commit they were last indexed at.
    const graphCommits = new Map<string, string>();
    for (const r of repos) {
      const sha = skippedMeta.has(r.name) ? skippedMeta.get(r.name)!.lastIndexedSha : (repoChunkResults.get(r.name)?.sha ?? getRepoSha(r.path));
      if (sha) graphCommits.set(r.name, sha);
    }
    report({ phase: 'graphing', message: 'Saving system graph...', percent: 90, etaSeconds: -1 });
    await traceMemory('graph update (persist system graph)', log, async () => {
      if (graphUpdater && !graphUpdateFailed) {
        try {
          graphUpdater.replaceCrossRepoEdges(allCrossEdges);
          graphUpdater.setRepoCommits(graphCommits);
          const { nodeCount, edgeCount } = graphUpdater.finalize();
          log(`Updated project graph in place (${reposToIndex.length} re-indexed, ${removedRepos.length} removed repos: ${nodeCount} nodes, ${edgeCount} edges)`);
          await uploadSystemGraphIfRemote(storage, basePath, log);
        } catch (e) { graphUpdateFailure(e); }
      }
      if (graphUpdater && graphUpdateFailed) {
        try { graphUpdater.abort(); } catch { /* already rolled back */ }
        graphWriter = await createSystemGraphSqliteWriter(basePath);
        if (graphWriter) {
          for (const r of repos) {
            try {
              const g = await storage.blobs.getJson<GraphifyOutput>(`${r.name}/graph.json`);
              if (g) graphWriter.addRepoGraph(r.name, g);
            } catch (e) { log(`Warning: stored graph load failed for ${r.name}: ${e}`); }
          }
          graphWriter.addCrossRepoEdges(allCrossEdges);
        }
      }
      if (graphWriter) {
        // Streamed path: nodes/edges already written per-repo; backfill degrees +
        // close. Community detection is skipped — `systemCommunity` has no readers.
        try {
          graphWriter.setRepoCommits(graphCommits);
          const { nodeCount, edgeCount } = graphWriter.finalize();
          log(`Saved project graph to ${join(basePath, 'system_graph.sqlite')} (streamed: ${nodeCount} nodes, ${edgeCount} edges)`);
          await uploadSystemGraphIfRemote(storage, basePath, log);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[knowledge-core] Could not persist system graph (streamed): ${msg}. Cross-repo graph tools will be unavailable; search and embeddings are unaffected.`);
        }
      } else if (graphBuilder) {
        // In-memory fallback (no sqlite driver): detect communities, then write
        // the whole graph to sqlite if a driver appears, else the legacy JSON blob.
        graphBuilder.detectCommunities();
        try {
          const wroteSqlite = await writeSystemGraphSqlite(basePath, graphBuilder!, graphCommits);
          if (wroteSqlite) {
            log(`Saved project graph to ${join(basePath, 'system_graph.sqlite')}`);
            await uploadSystemGraphIfRemote(storage, basePath, log);
          } else {
            // No sqlite driver → legacy compact JSON blob (byte-parity via putText).
            await storage.blobs.putText('system_graph_v2.json', JSON.stringify(graphBuilder!.exportJson()));
            log(`Saved project graph to ${join(basePath, 'system_graph_v2.json')} (no sqlite driver; JSON fallback)`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[knowledge-core] Could not persist system graph (${graphBuilder!.nodeCount} nodes, ${graphBuilder!.edgeCount} edges): ${msg}. Cross-repo graph tools will be unavailable; search and embeddings are unaffected.`);
        }
      }
    });

    // 11. (The chunk files were written right after chunking, above — chunks
    // stream from shards to blobs and never sit in memory through the graph build.)

    // 11b. Save stale files list (for incremental embedding cleanup).
    // Includes both deleted AND modified files: chunk ids are position-keyed
    // (chunker.ts chunkId), so an in-place edit at the same line range produces
    // an identical id and the embedder's id-set filter would otherwise leave
    // the old vector in LanceDB unchanged. Listing modified files here lets
    // embedChunks() wipe their old chunks before re-embedding.
    const allStaleFiles: Array<{ repoName: string; filePath: string }> = [];
    for (const repo of reposToIndex) {
      const result = repoChunkResults.get(repo.name);
      // A repo indexed for the first time has no rows to wipe.
      if (!result || !(await readRepoIndexMeta(basePath, repo.name, storage.blobs))) continue;
      for (const f of result.deletedFiles ?? []) {
        allStaleFiles.push({ repoName: repo.name, filePath: f });
      }
      for (const f of result.changedFiles ?? []) {
        allStaleFiles.push({ repoName: repo.name, filePath: f });
      }
    }
    // Keep entries a previous embed hasn't applied yet (it failed or never ran):
    // overwriting would drop those files' pending wipes.
    const listed = new Set(allStaleFiles.map((f) => `${f.repoName}\0${f.filePath}`));
    for (const f of await this.getDeletedFiles(storage.blobs)) {
      if (!listed.has(`${f.repoName}\0${f.filePath}`)) allStaleFiles.push(f);
    }
    await storage.blobs.putText('deleted_files.json', JSON.stringify(allStaleFiles));

    // Repos whose chunk files changed, or that were removed, since the embed
    // step last ran: embedChunks diffs, embeds and sweeps only those. Merged
    // with a list a previous embed hasn't applied yet.
    const pending = await readEmbedPending(storage.blobs);
    await storage.blobs.putJson(EMBED_PENDING_KEY, {
      all: pending.all,
      repos: [...new Set([...pending.repos, ...repoChunkResults.keys()])],
      removed: [...new Set([...pending.removed, ...removedRepos])],
    } satisfies EmbedPending);

    // 12. Save per-repo metadata
    for (const repo of reposToIndex) {
      const result = repoChunkResults.get(repo.name);
      // Writer mode discards the clone before we get here — the sha was
      // captured inside the pipeline (pre-discard); fall back to the local
      // checkout only when the pipeline didn't run for this repo.
      const sha = result?.sha ?? getRepoSha(repo.path);
      const totalChunkCount = result ? Object.values(result.fileIndex).reduce((sum: number, f: any) => sum + f.chunkCount, 0) : 0;
      if (sha) {
        // The repo's unchanged rows keep the vector space they were embedded in
        // until the embed step records the next one.
        const prev = await readRepoIndexMeta(basePath, repo.name, storage.blobs);
        await writeRepoIndexMeta(storage.blobs, repo.name, {
          lastIndexedSha: sha,
          lastIndexedAt: new Date().toISOString(),
          chunkCount: totalChunkCount,
          embeddingProvider: 'pending',
          embeddingModel: prev?.embeddingModel,
          embeddingDimensions: prev?.embeddingDimensions,
          files: result?.fileIndex,
          workingTree: result?.workingTree,
          chunkIdVersion: CHUNK_ID_VERSION,
          // Only a run that walked the repo under the current set may record
          // it — otherwise newly indexable files would be skipped for good.
          sourceSetVersion: result ? SOURCE_SET_VERSION : prev?.sourceSetVersion,
          // Serializable form (WorkspaceMap holds Maps) — rehydrated when this
          // repo is later skipped, for cross-repo workspace-dep correlation.
          workspacePackages: workspaceMaps.get(repo.name)?.packages,
        });
      }
    }

    for (const name of removedRepos) {
      try {
        await storage.blobs.deletePrefix(`${name}/`);
        log(`Removed ${name} — no longer in the workspace`);
      } catch (e) {
        log(`Warning: could not remove stored artifacts of ${name}: ${e}`);
      }
    }

    // Rolled-up stats: index_status / GET /status read ONE small blob instead
    // of walking every repo's index_meta (800 reads per call at org scale).
    try {
      await putJsonAtomically(storage.blobs, 'index_stats.json', {
        repos: repoStats.map((r) => ({
          ...r,
          chunkCount: repoTotals.get(r.name)?.chunks ?? r.chunkCount,
          chunkTokens: repoTotals.get(r.name)?.tokens ?? 0,
        })),
        totalChunks: mergedChunkCount,
        totalTokens: mergedTokenSum,
        crossRepoEdges: crossRepoEdgeCount,
        embeddingProvider: 'pending',
        lastIndexed: new Date().toISOString(),
      });
    } catch { /* rollup is an optimization — getStats falls back to the walk */ }

    // Signal read replicas: chunks + graph + metas for this cycle are visible.
    // With the side index on, readers move only when the run publishes.
    if (!sideIndexOn()) await bumpIndexGeneration(storage.blobs, 'buildKB', log, run);

    const durationMs = Date.now() - startTime;
    report({ phase: 'done', message: `KB built: ${mergedChunkCount} chunks, ${crossRepoEdgeCount} edges in ${formatEta(Math.ceil(durationMs / 1000))}`, percent: 100, etaSeconds: 0, skippedRepos });

    return {
      project,
      repos: repoStats,
      totalChunks: mergedChunkCount,
      totalTokens: mergedTokenSum,
      crossRepoEdges: crossRepoEdgeCount,
      durationMs,
      chunksPath,
    };
  }

  // ---------------------------------------------------------------------------
  // EMBED — incremental: only embeds new/changed chunks, preserves existing.
  // ---------------------------------------------------------------------------

  async embedChunks(
    project: string,
    config: KnowledgeConfig,
    opts?: {
      onProgress?: (msg: string) => void;
      onDetailedProgress?: (progress: IndexProgress) => void;
    },
  ): Promise<IndexStats> {
    const log = opts?.onProgress ?? (() => {});
    const storage = resolveStorage(project, config);
    if (sideIndexOn()) {
      const run: RunTrace = this.run ?? { label: project, start: Date.now(), changedRepos: 0, bumps: 0 };
      const outcome: SideRunOutcome = { rowsWritten: 0, rowsDeleted: 0, optimized: null, kind: 'side run' };
      try {
        const stats = await runSideIndex({
          project,
          config,
          storage,
          log,
          report: opts?.onDetailedProgress ?? (() => {}),
          bumpGeneration: () => bumpIndexGeneration(storage.blobs, 'side index publish', log, run),
          calibration: () => sideIndexCalibration(storage, config, log),
          embedAll: () => this.embedAllChunks(project, config, opts),
          outcome,
        });
        logRunSummary(log, run, outcome.rowsWritten, outcome.rowsDeleted, storage.vectors, outcome);
        return stats;
      } finally {
        this.run = null;
      }
    }
    await retireSideIndexIfPresent({ project, config, storage, log });
    return this.embedAllChunks(project, config, opts);
  }

  private async embedAllChunks(
    project: string,
    config: KnowledgeConfig,
    opts?: {
      onProgress?: (msg: string) => void;
      onDetailedProgress?: (progress: IndexProgress) => void;
    },
  ): Promise<IndexStats> {
    const log = opts?.onProgress ?? (() => {});
    const report = opts?.onDetailedProgress ?? (() => {});
    const startTime = Date.now();
    const run: RunTrace = this.run ?? { label: project, start: startTime, changedRepos: 0, bumps: 0 };
    this.run = null;
    const storage = resolveStorage(project, config);
    const basePath = storage.basePath;

    // The index's repos and totals come from the stats rollup buildKB writes
    // (cross-repo edges are counted there too); their chunks from each repo's
    // chunk file (repo-chunks.ts).
    const indexStats = await storage.blobs
      .getJson<{ repos?: Array<{ name: string; chunkCount?: number }>; totalChunks?: number; totalTokens?: number; crossRepoEdges?: number }>('index_stats.json')
      .catch(() => null);
    const indexedRepos = indexStats?.repos ?? [];
    if (indexedRepos.length === 0) {
      throw new Error(`No chunks found — run Build KB first (no indexed repos under ${basePath}).`);
    }
    const repoNames = indexedRepos.map((r) => r.name);
    const totalChunks = indexStats?.totalChunks ?? 0;
    const totalTokens = indexStats?.totalTokens ?? 0;
    const crossRepoEdges = indexStats?.crossRepoEdges ?? 0;
    const repoStatsOut = indexedRepos.map((r) => ({ name: r.name, chunkCount: r.chunkCount ?? 0, language: '' }));

    // Open vector store. healCorrupt: this is the write/rebuild path, so if a
    // prior run left the table corrupt (killed mid-write → 0-byte fragment),
    // drop it and rebuild from the chunk files rather than failing every reindex.
    const vectorStore = storage.vectors;
    await vectorStore.init({ healCorrupt: true });

    // Which repos to diff, embed and sweep: those whose chunk files changed, or
    // that were removed, since the last embed (buildKB's list) — so a cycle's
    // embed work tracks the change, not the corpus. A full pass over every repo
    // (plus a sweep of rows no chunk file lists) when the list predates this
    // version, or the table is empty (first run, or a corrupt store dropped).
    const toEmbed = await readEmbedPending(storage.blobs);
    const rowCount = (await vectorStore.getStats().catch(() => null))?.rowCount ?? 0;
    const full = toEmbed.all || rowCount === 0;
    const current = new Set(repoNames);
    const scope = full ? repoNames : [...new Set(toEmbed.repos)].filter((n) => current.has(n));
    const removedRepos = toEmbed.removed.filter((n) => !current.has(n));

    // Rows of changed/deleted files (listed by buildKB) are stale. Chunk ids are
    // hash(repoName, filePath, startLine, endLine), so a changed file's new
    // chunks can take ids its old rows hold: note each stale row's
    // (id, contentHash), treat those ids as not embedded in the diff below, and
    // delete exactly those rows after the embed loop. Until then their vectors
    // stay in the table for reuse by content. A stale row whose id and text
    // both come back is simply kept.
    const deletedFiles = await this.getDeletedFiles(storage.blobs);
    const staleRows = new Map<string, Set<string>>(); // id → contentHashes
    if (deletedFiles.length > 0) {
      const byRepo = new Map<string, string[]>();
      for (const d of deletedFiles) {
        const list = byRepo.get(d.repoName) ?? [];
        list.push(d.filePath);
        byRepo.set(d.repoName, list);
      }
      for (const [repoName, filePaths] of byRepo) {
        log(`Re-planning ${filePaths.length} changed/deleted files from ${repoName}...`);
        for (const r of await vectorStore.getFileRowHashes(project, repoName, filePaths)) {
          const hashes = staleRows.get(r.id) ?? new Set<string>();
          hashes.add(r.contentHash);
          staleRows.set(r.id, hashes);
        }
      }
    }

    // Which of the scope's chunks are already embedded (id-set diff). Bounded:
    // holds only the id strings, never the chunk bodies.
    const existingIds = new Set<string>();
    if (rowCount > 0 && scope.length > 0) {
      for (const id of await vectorStore.getChunkIds(project, full ? undefined : scope)) existingIds.add(id);
    }
    for (const id of staleRows.keys()) existingIds.delete(id);

    // Pass 1 — stream the scope's chunk files to find what needs embedding,
    // WITHOUT ever holding all chunks in memory. At org scale (~810k chunks,
    // each carrying full source + contextualized text) the old
    // `readChunksFile()` array was multi-GB and OOM'd the embed step (the
    // crash surfaced during "Removing stale chunks", but the array — loaded
    // here, before deletion — was the resident hog). Streaming bounds memory
    // to the id-set + one in-flight batch (see pass 2 below).
    let scopeChunks = 0;
    let newChunkCount = 0;
    const listedIds = new Set<string>();
    // A reservoir sample of named chunks: the source of the query-like probes
    // that calibrate the vector index's nprobes (maintainVectorIndex).
    const probeChunks: CodeChunk[] = [];
    let named = 0;
    let seed = 0x2545f491;
    const rand = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const sampleProbe = (c: CodeChunk): void => {
      if (!c.entityName || c.entityName.length < 4) return;
      named++;
      if (probeChunks.length < CALIBRATION_PROBES) probeChunks.push(c);
      else {
        const j = Math.floor(rand() * named);
        if (j < CALIBRATION_PROBES) probeChunks[j] = c;
      }
    };
    for await (const c of iterateRepoChunks(storage.blobs, scope)) {
      scopeChunks++;
      listedIds.add(c.id);
      sampleProbe(c);
      if (existingIds.has(c.id)) continue;
      // Same id, same text as a stale row: keep that row as it is.
      const stale = staleRows.get(c.id);
      if (stale?.delete(contentHash(c.contextualizedContent))) {
        existingIds.add(c.id);
        continue;
      }
      newChunkCount++;
    }
    log(full
      ? `Loaded ${scopeChunks} chunks of all ${scope.length} repos`
      : `Loaded ${scopeChunks} chunks of ${scope.length} changed repos (${totalChunks} in the index)`);

    // The chunk files are the corpus: the scope's rows they no longer list — a
    // file deletion a fallback re-chunk caught, chunks from an older id scheme;
    // in a full pass also rows of repos no longer indexed — are swept, after the
    // embed loop so their vectors can be reused first (their ids can't collide
    // with a listed chunk). Removed repos' rows go by repo name. A full pass
    // that finds no chunks at all is treated as a failed build, not as
    // "delete everything".
    const orphanIds = full && scopeChunks === 0 ? [] : [...existingIds].filter((id) => !listedIds.has(id));
    const staleLeft = [...staleRows].flatMap(([id, hashes]) => [...hashes].map((h) => ({ id, contentHash: h })));
    // At least this many rows go (a removed repo has at least one).
    const rowsDeleted = staleLeft.length + orphanIds.length + removedRepos.length;
    const sweep = async (): Promise<void> => {
      // A stale row whose id no listed chunk took can go by id (cheap IN-list
      // deletes); only ids a new chunk now holds need the exact pair.
      const takenIds = staleLeft.filter((r) => listedIds.has(r.id));
      const byId = [...staleLeft.filter((r) => !listedIds.has(r.id)).map((r) => r.id), ...orphanIds];
      if (staleLeft.length > 0) log(`Removing ${staleLeft.length} stale rows of changed/deleted files...`);
      if (orphanIds.length > 0) log(`Removing ${orphanIds.length} rows no chunk file lists...`);
      if (removedRepos.length > 0) log(`Removing the rows of ${removedRepos.length} repos no longer indexed...`);
      await vectorStore.deleteRows(takenIds);
      await vectorStore.deleteChunksByIds(byId);
      await vectorStore.deleteRepoRows(project, removedRepos);
    };
    // Real search queries (calibration_queries.json), when present, are the
    // probes: the probe count then fits what people search for. Otherwise
    // probes come from the scope's chunks; a small scope is topped up from
    // other repos' files, visited in a seeded random order — read only when a
    // calibration actually runs.
    const realQueries = await readCalibrationQueries(storage.blobs, log);
    const calibration = {
      calibrationKey: calibrationKey({ realQueriesHash: realQueries ? contentHash(JSON.stringify(realQueries)).slice(0, 12) : undefined }),
    };
    // A text the embedding provider refuses as blocked is left out of the probes.
    const embedProbes = async (texts: string[]): Promise<number[][]> =>
      (await embedSkippingBlocked(createEmbeddingProvider(config.embedding), texts, () => {}))
        .filter((v): v is number[] => v !== null);
    const probes = async (): Promise<number[][]> => {
      if (realQueries) return embedProbes(realQueries);
      if (named < CALIBRATION_PROBES * 20) {
        const inScope = new Set(scope);
        const others = repoNames.filter((n) => !inScope.has(n));
        for (let i = others.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [others[i], others[j]] = [others[j], others[i]];
        }
        for (const name of others) {
          for await (const c of iterateRepoChunks(storage.blobs, [name])) sampleProbe(c);
          if (named >= CALIBRATION_PROBES * 20) break;
        }
      }
      return probeChunks.length > 0 ? embedProbes(calibrationProbeTexts(probeChunks)) : [];
    };

    if (newChunkCount === 0 && deletedFiles.length === 0) {
      await traceMemory('delete stale rows', log, sweep);
      // All vectors already present, so DON'T re-embed. But build the full-text
      // (BM25) index if it is missing: a prior run that wrote vectors then
      // aborted before the post-loop FTS build leaves none, and this "nothing
      // new" path is the only one a re-run reaches. An existing index is kept;
      // maintainVectorIndex's optimize() folds in rows it doesn't cover yet.
      log('All chunks already embedded — ensuring full-text index is built (no re-embed).');
      await traceMemory('full-text index', log, () => vectorStore.ensureFtsIndex());
      // Heal missing scalar + vector indexes too (a prior run could have aborted
      // before building them) so filtered search / graph expansion / vector search
      // stay index-backed rather than full-scanning, and run the vector-index step
      // (build / due retrain / optimize — a prior run may also have died before
      // folding its appends in).
      await traceMemory('scalar indexes', log, () => vectorStore.ensureScalarIndexes());
      const vectorIndex = await maintainWithTrace(vectorStore, storage.blobs, { rowsWritten: 0, rowsDeleted, probes, ...calibration }, log);
      await storage.blobs.putJson(EMBED_PENDING_KEY, { all: false, repos: [], removed: [] } satisfies EmbedPending);
      // optimize() prunes dataset versions past the retention window; readers
      // only reopen on a generation bump, so signal them or a reader pinned to
      // a pruned version would lose its files.
      if (process.env.CODE_SEARCH_SWAP_WARMUP === '1') await writeWarmupSet(storage, vectorStore as VectorStore, { seed: 6 });
      await bumpIndexGeneration(storage.blobs, 'embed, nothing new', log, run);
      logRunSummary(log, run, 0, rowsDeleted, vectorStore);
      report({ phase: 'done', message: 'All chunks already embedded', percent: 100, etaSeconds: 0 });
      return {
        project,
        repos: repoStatsOut,
        totalChunks,
        totalTokens,
        embeddingProvider: 'cached',
        embeddingDimensions: 0,
        crossRepoEdges,
        lastIndexed: new Date().toISOString(),
        indexDurationMs: Date.now() - startTime,
        ...(vectorIndex ? { vectorIndex } : {}),
      };
    }

    // Embed only new/changed chunks.
    const embedder = createEmbeddingProvider(config.embedding);
    const isOllama = embedder.name === 'ollama';
    // Operational tuning. Cloud providers (OpenAI, etc.) parallelize across many
    // in-flight requests, so embedding throughput scales ~linearly with
    // concurrency until the provider's TPM rate limit kicks in (then embedFetch's
    // 429 backoff paces it). Ollama is a local single-runtime — concurrency
    // doesn't help and oversubscribes the GPU/CPU — so keep it serial. Override
    // per deployment (e.g. raise concurrency on a higher OpenAI tier):
    //   CODE_SEARCH_EMBEDDING_CONCURRENCY (default 8), _BATCH_SIZE (default 128).
    const envInt = (key: string, dflt: number): number => {
      const n = parseInt(process.env[key] ?? '', 10);
      return Number.isFinite(n) && n > 0 ? n : dflt;
    };
    const batchSize = envInt('CODE_SEARCH_EMBEDDING_BATCH_SIZE', isOllama ? 10 : 128);
    const concurrency = isOllama ? 1 : envInt('CODE_SEARCH_EMBEDDING_CONCURRENCY', 8);

    log(`Embedding ${newChunkCount} new chunks with ${embedder.name} (${totalChunks - newChunkCount} already embedded, batch ${batchSize} × concurrency ${concurrency})...`);
    // The contentHash index must exist before the reuse lookups below (an
    // upgraded table gets the column and its index here, not after the loop).
    await vectorStore.ensureScalarIndexes();

    // Embedding reuse: a chunk whose exact text a row already holds takes that
    // row's vector instead of a provider call. Only within one embedding space:
    // the first batch with reusable vectors embeds one of those texts and
    // compares (every batch waits on that one answer), so a provider / model /
    // dimension change never reuses a vector.
    let reused = 0;
    let sameSpace: Promise<boolean> | undefined;
    // A chunk the embedding provider refuses as blocked content (the LiteLLM
    // gateway's guardrails) is skipped and logged instead of failing the run, and
    // tried again whenever its repo next changes. More than a few files' worth
    // points at a provider-wide policy change rather than a few test files, so
    // the run fails as before.
    const maxBlocked = Math.max(50, Math.ceil(newChunkCount * 0.01));
    let blocked = 0;
    const embedBatch = async (chunks: CodeChunk[]): Promise<Array<number[] | null>> => {
      const texts = chunks.map((c) => c.contextualizedContent);
      const hashes = texts.map(contentHash);
      const known = await vectorStore.getVectorsByContentHash([...new Set(hashes)]);
      const vectors: Array<number[] | undefined> = hashes.map((h) => known.get(h));
      let fromStore = vectors.filter(Boolean).length;
      const hit = vectors.findIndex(Boolean);
      if (hit >= 0) {
        let probe: number[] | undefined;
        const stored = vectors[hit]!;
        sameSpace ??= embedder.embed([texts[hit]]).then(([v]) => {
          probe = v;
          return v.length === stored.length && cosineSimilarity(v, stored) > 0.99;
        }, (err: unknown) => {
          // A blocked probe text can't confirm the space: reuse nothing this run.
          if (err instanceof EmbeddingContentBlockedError) return false;
          throw err;
        });
        if (!(await sameSpace)) {
          vectors.fill(undefined);
          fromStore = 0;
        }
        if (probe) {
          if (vectors[hit]) fromStore--;
          vectors[hit] = probe;
        }
      }
      const missing = vectors.flatMap((v, i) => (v ? [] : [i]));
      const out: Array<number[] | null> = vectors.map((v) => v ?? null);
      if (missing.length > 0) {
        const fresh = await embedSkippingBlocked(embedder, missing.map((i) => texts[i]), (k, reason) => {
          const c = chunks[missing[k]];
          log(`  Skipped ${c.repoName}/${c.filePath}:${c.startLine}-${c.endLine}: the embedding provider blocked it (${reason})`);
          if (++blocked > maxBlocked) {
            throw new Error(`${blocked} chunks blocked by the embedding provider, more than the ${maxBlocked} a run skips: a provider policy change, not a few files, is the likely cause, so the run fails.`);
          }
        });
        missing.forEach((i, k) => { out[i] = fresh[k]; });
      }
      reused += fromStore;
      return out;
    };

    // Stream the scope's chunk files a second time and embed only the new ones, in batches.
    // Up to `concurrency` batches are in flight at once. Embedded rows go into
    // a buffer that is appended to LanceDB once it holds WRITE_ROWS rows (and
    // once more at the end): every append is a LanceDB commit — a new version
    // plus a data file — so appending per embedding batch would make commits,
    // files and version-cleanup work scale with chunks / batchSize. Appends are
    // serialized via writeChain (LanceDB's add must not run concurrently on
    // one table). Crucially we NEVER materialize the full chunk set nor a
    // pre-sliced `batches[][]`: the producer reads one chunk at a time, fills a
    // batch, dispatches it, then blocks until an in-flight slot frees. Memory
    // stays bounded to the id-set + ~concurrency batches + one write buffer
    // regardless of corpus size. The run stays resumable: new chunks are
    // diffed against ids already in the store, so a crash loses at most the
    // unwritten buffer and a re-run continues from there. FTS is checked once
    // after the loop (skipIndex).
    const WRITE_ROWS = 4096;
    const totalBatches = Math.max(1, Math.ceil(newChunkCount / batchSize));
    let batchesDone = 0;
    let embedded = 0;
    let stored = 0;
    const embedStartTime = Date.now();
    let writeChain: Promise<void> = Promise.resolve();
    let pending: Array<CodeChunk & { embedding: number[] }> = [];
    // Append the buffered rows after any earlier append; resolves once written.
    const flush = (): Promise<void> => {
      const rows = pending;
      pending = [];
      if (rows.length === 0) return writeChain;
      return (writeChain = writeChain.then(async () => {
        await vectorStore.addChunks(rows, { skipIndex: true });
        stored += rows.length;
      }));
    };

    // When any batch fails, signal the producer + siblings to stop and surface
    // the error after all in-flight batches settle — otherwise a failed batch
    // rejects while its siblings keep embedding + mutating progress in the
    // background ("zombie" workers), so the run reads as failed yet the count
    // keeps rising.
    let aborted: unknown = null;
    const inFlight = new Set<Promise<void>>();

    const dispatch = (batchChunks: CodeChunk[]): void => {
      const task = (async () => {
        if (aborted) return;
        try {
          const batchEmbeddings = await embedBatch(batchChunks);
          if (aborted) return;
          batchChunks.forEach((chunk, j) => {
            const embedding = batchEmbeddings[j];
            if (embedding) pending.push({ ...chunk, embedding });
          });
          embedded += batchChunks.length;
          batchesDone++;
          if (pending.length >= WRITE_ROWS) await flush();
          if (aborted) return;

          const elapsed = Date.now() - embedStartTime;
          const msPerBatch = elapsed / batchesDone;
          const etaSeconds = Math.ceil((msPerBatch * (totalBatches - batchesDone)) / 1000);
          const percent = Math.round(5 + (batchesDone / totalBatches) * 85);

          report({
            phase: 'embedding',
            message: `Embedding: ${embedded}/${newChunkCount} new (~${etaSeconds}s remaining)`,
            percent, etaSeconds,
            chunksTotal: newChunkCount, chunksProcessed: embedded,
          });

          if (batchesDone % 10 === 0 || batchesDone === totalBatches) {
            log(`  Embedded ${embedded}/${newChunkCount} (ETA: ${formatEta(etaSeconds)})`);
          }
        } catch (err) {
          aborted = err; // stop producer + siblings; rethrown after all settle
        }
      })();
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    };

    await traceMemory('embed', log, async () => {
      let batch: CodeChunk[] = [];
      for await (const c of iterateRepoChunks(storage.blobs, scope)) {
        if (aborted) break;
        if (existingIds.has(c.id)) continue;
        batch.push(c);
        if (batch.length >= batchSize) {
          dispatch(batch);
          batch = [];
          // Back-pressure: never let more than `concurrency` batches be resident.
          while (inFlight.size >= concurrency && !aborted) await Promise.race(inFlight);
        }
      }
      if (batch.length > 0 && !aborted) dispatch(batch);
      await Promise.all(inFlight);
      if (!aborted) {
        try { await flush(); } catch (err) { aborted = err; }
      }
      if (aborted) throw aborted; // no zombies left running; fail the run cleanly
    });
    await traceMemory('delete stale rows', log, sweep);

    // Build the full-text + scalar indexes if missing, after all batches are
    // inserted; existing ones are kept and optimize() below folds the appends in.
    report({ phase: 'storing', message: 'Building search indexes...', percent: 92, etaSeconds: -1 });
    if (newChunkCount > 0) {
      await traceMemory('full-text index', log, () => vectorStore.ensureFtsIndex());
    }
    // Scalar indexes (repoName/project/filePath/entityName/id) turn graph-expansion
    // + filtered search from full-table scans into indexed lookups; the vector
    // index (IVF_FLAT default, IVF_PQ when storage.vector.lancedb.index is set)
    // turns brute-force KNN into probed-partition reads — together the
    // query-latency win at org scale. maintainVectorIndex builds it once the
    // table is big enough, retrains it in place once the rows written since its
    // last training reach the retrain ratio, and optimizes (folds this run's
    // appends into every index, compacts, prunes).
    await traceMemory('scalar indexes', log, () => vectorStore.ensureScalarIndexes());
    const vectorIndex = await maintainWithTrace(vectorStore, storage.blobs, { rowsWritten: stored, rowsDeleted, probes, ...calibration }, log);
    log(`Stored ${newChunkCount - blocked} new chunks in LanceDB (${reused} reused by content, ${deletedFiles.length} files re-planned${blocked ? `, ${blocked} blocked by the embedding provider and skipped` : ''})`);
    // The stale-file list is applied — clear it, or a later no-change cycle
    // (buildKB returns early without rewriting it) would wipe those files again
    // with nothing left to re-embed them.
    if (deletedFiles.length > 0) await storage.blobs.putText('deleted_files.json', '[]');
    // Likewise the list of repos to embed: all applied.
    await storage.blobs.putJson(EMBED_PENDING_KEY, { all: false, repos: [], removed: [] } satisfies EmbedPending);

    // Record the embedding space on the repos embedded this run.
    for (const repoName of scope) {
      const metaKey = `${repoName}/index_meta.json`;
      try {
        const meta = await storage.blobs.getJson<RepoIndexMeta>(metaKey);
        if (meta) {
          meta.embeddingProvider = embedder.name;
          meta.embeddingModel = embedder.model;
          meta.embeddingDimensions = embedder.dimensions;
          meta.lastIndexedAt = new Date().toISOString();
          await storage.blobs.putJson(metaKey, meta);
        }
      } catch { /* ok */ }
    }

    const durationMs = Date.now() - startTime;
    // Patch the stats rollup now that the embedding provider is committed.
    try {
      const rollup = await storage.blobs.getJson<Record<string, unknown>>('index_stats.json');
      if (rollup) {
        await putJsonAtomically(storage.blobs, 'index_stats.json', {
          ...rollup,
          embeddingProvider: embedder.name,
          lastIndexed: new Date().toISOString(),
        });
      }
    } catch { /* optimization only */ }

    // Signal read replicas: the vector + FTS state for this cycle is visible.
    if (process.env.CODE_SEARCH_SWAP_WARMUP === '1') await writeWarmupSet(storage, vectorStore as VectorStore, { seed: 6 });
    await bumpIndexGeneration(storage.blobs, 'embed', log, run);
    logRunSummary(log, run, stored, rowsDeleted, vectorStore);
    report({ phase: 'done', message: `Embedded ${newChunkCount} new chunks (${deletedFiles.length} removed) in ${formatEta(Math.ceil(durationMs / 1000))}`, percent: 100, etaSeconds: 0 });

    return {
      project,
      repos: repoStatsOut,
      totalChunks,
      totalTokens,
      embeddingProvider: embedder.name,
      embeddingDimensions: embedder.dimensions,
      crossRepoEdges,
      lastIndexed: new Date().toISOString(),
      indexDurationMs: durationMs,
      ...(vectorIndex ? { vectorIndex } : {}),
    };
  }

  /** Read the deleted files list saved by buildKB */
  private async getDeletedFiles(blobs: BlobStorePort): Promise<Array<{ repoName: string; filePath: string }>> {
    try {
      return (await blobs.getJson<Array<{ repoName: string; filePath: string }>>('deleted_files.json')) ?? [];
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // FULL INDEX — convenience: buildKB + embedChunks in one call
  // ---------------------------------------------------------------------------

  async indexProject(
    project: string,
    repos: Array<{ name: string; path: string; language: string }>,
    config: KnowledgeConfig,
    opts?: {
      onProgress?: (msg: string) => void;
      onDetailedProgress?: (progress: IndexProgress) => void;
      force?: boolean;
    },
  ): Promise<IndexStats> {
    // Phase 1: Build KB (fast)
    await this.buildKB(project, repos, config, opts);

    // Phase 2: Embed (slow)
    return this.embedChunks(project, config, opts);
  }

  /** Load index statistics for a project */
  async getStats(project: string, config?: KnowledgeConfig): Promise<IndexStats> {
    const storage = resolveStorage(project, config);
    const basePath = storage.basePath;
    const vectorIndex = await readVectorIndexHealth(storage.blobs);
    const withVectorIndex = (s: IndexStats): IndexStats => (vectorIndex ? { ...s, vectorIndex } : s);

    // Fast path: the writer's rolled-up stats — one small blob read instead of
    // a vector-store connect + a meta read per repo.
    try {
      const rollup = await storage.blobs.getJson<{
        repos: Array<{ name: string; chunkCount: number; language: string }>;
        totalChunks: number;
        totalTokens: number;
        crossRepoEdges: number;
        embeddingProvider: string;
        lastIndexed: string;
      }>('index_stats.json');
      if (rollup) {
        return withVectorIndex({
          project,
          repos: rollup.repos,
          totalChunks: rollup.totalChunks,
          totalTokens: rollup.totalTokens,
          embeddingProvider: rollup.embeddingProvider,
          embeddingDimensions: 0,
          crossRepoEdges: rollup.crossRepoEdges,
          lastIndexed: rollup.lastIndexed,
          indexDurationMs: 0,
        });
      }
    } catch { /* fall back to the walk */ }

    const store = storage.vectors;
    await store.init();
    const stats = await store.getStats();

    // Read metadata from per-repo index_meta.json files
    let provider = 'unknown';
    let lastIndexed = '';
    const repos: Array<{ name: string; chunkCount: number; language: string }> = [];

    try {
      for (const entry of await listRepoNames(storage)) {
        const meta = await readRepoIndexMeta(basePath, entry, storage.blobs);
        if (meta) {
          repos.push({ name: entry, chunkCount: meta.chunkCount, language: '' });
          if (meta.embeddingProvider !== 'unknown') provider = meta.embeddingProvider;
          if (meta.lastIndexedAt > lastIndexed) lastIndexed = meta.lastIndexedAt;
        }
      }
    } catch { /* ignore */ }

    return withVectorIndex({
      project,
      repos,
      totalChunks: stats?.rowCount ?? 0,
      totalTokens: 0,
      embeddingProvider: provider,
      embeddingDimensions: 0,
      crossRepoEdges: 0,
      lastIndexed,
      indexDurationMs: 0,
    });
  }
}

// ---------------------------------------------------------------------------
// Path-based discovery — NO YAML, NO config. Just a directory path.
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', 'build', '__pycache__', '.venv', 'vendor', 'target']);

/**
 * Discover repos from a directory path. Zero config required.
 *
 * - If path IS a git repo → single repo
 * - If path CONTAINS git repos → multi-repo (scans subdirs)
 */
export function discoverRepos(directoryPath: string): Array<{ name: string; path: string; language: string }> {
  if (!existsSync(directoryPath)) return [];

  const repos: Array<{ name: string; path: string; language: string }> = [];

  // Check if directory itself is a git repo
  if (existsSync(join(directoryPath, '.git'))) {
    repos.push({
      name: basename(directoryPath),
      path: directoryPath,
      language: detectLanguage(directoryPath),
    });
    return repos;
  }

  // Scan subdirectories for git repos
  try {
    for (const entry of readdirSync(directoryPath)) {
      if (SKIP_DIRS.has(entry)) continue;
      const fullPath = join(directoryPath, entry);
      try {
        if (!statSync(fullPath).isDirectory()) continue;
      } catch { continue; }
      if (!existsSync(join(fullPath, '.git'))) continue;

      // A symlinked entry (a versioned clone behind a stable name) is read
      // through its real directory, so a re-pointed link mid-run cannot mix versions.
      let repoPath = fullPath;
      try { if (lstatSync(fullPath).isSymbolicLink()) repoPath = realpathSync(fullPath); } catch { continue; }

      repos.push({
        name: entry,
        path: repoPath,
        language: detectLanguage(repoPath),
      });
    }
  } catch { /* ignore */ }

  return repos;
}

/** Detect primary language of a repo from manifest files and file extensions */
function detectLanguage(repoPath: string): string {
  // Manifest-based detection (most reliable)
  if (existsSync(join(repoPath, 'go.mod'))) return 'go';
  if (existsSync(join(repoPath, 'Cargo.toml'))) return 'rust';
  if (existsSync(join(repoPath, 'pom.xml')) || existsSync(join(repoPath, 'build.gradle'))) return 'java';
  if (existsSync(join(repoPath, 'composer.json'))) return 'php';
  if (existsSync(join(repoPath, 'pyproject.toml')) || existsSync(join(repoPath, 'setup.py'))) return 'python';

  // Check package.json for TS vs JS
  if (existsSync(join(repoPath, 'package.json'))) {
    if (existsSync(join(repoPath, 'tsconfig.json'))) return 'typescript';
    return 'javascript';
  }

  return 'unknown';
}

/**
 * Build KB from a directory path — fast, no embedding.
 * Profiles repos, chunks files, builds AST graphs, detects cross-repo edges.
 * Saves each re-chunked repo's chunk file for later embedding.
 */
export async function buildKBFromPath(
  projectName: string,
  directoryPath: string,
  opts?: {
    onProgress?: (msg: string) => void;
    onDetailedProgress?: (progress: IndexProgress) => void;
    force?: boolean;
    /** Explicit config — overrides the default project-yaml/env lookup. P2 entry point. */
    config?: KnowledgeConfig;
  },
): Promise<BuildKBResult> {
  const log = opts?.onProgress ?? (() => {});
  log(`Scanning ${directoryPath} for repos...`);
  const repos = await traceMemory('discover', log, async () => discoverRepos(directoryPath));
  if (repos.length === 0) throw new Error(`No git repos found in ${directoryPath}`);
  log(`Discovered ${repos.length} repos`);
  const indexer = new KnowledgeIndexer();
  const config = opts?.config ?? loadKnowledgeConfig(projectName);
  return indexer.buildKB(projectName, repos, config, opts);
}

/**
 * Embed chunks for a project that already has KB built.
 * Reads the chunk files of repos changed since the last embed, embeds the new
 * chunks with the configured provider, stores them in LanceDB.
 */
export async function embedFromPath(
  projectName: string,
  opts?: {
    onProgress?: (msg: string) => void;
    onDetailedProgress?: (progress: IndexProgress) => void;
    /** Explicit config — overrides the default project-yaml/env lookup. */
    config?: KnowledgeConfig;
  },
): Promise<IndexStats> {
  const indexer = new KnowledgeIndexer();
  const config = opts?.config ?? loadKnowledgeConfig(projectName);
  return indexer.embedChunks(projectName, config, opts);
}

/**
 * Full index from a directory path — buildKB + embed in one call.
 */
/** Bounded-scratch writer entry (k8s CronJob): index repos straight from
 *  their clone URLs. Unchanged repos are skipped via `git ls-remote` without
 *  cloning; changed ones are shallow-cloned into scratchDir, processed, and
 *  discarded — peak disk = pool concurrency × largest repo. */
export async function indexFromRemotes(
  project: string,
  remotes: Array<{ name: string; cloneUrl: string; language?: string }>,
  opts: {
    config: KnowledgeConfig;
    scratchDir?: string;
    force?: boolean;
    onProgress?: (msg: string) => void;
    onDetailedProgress?: (progress: IndexProgress) => void;
  },
): Promise<IndexStats> {
  const scratch = opts.scratchDir ?? join(tmpdir(), 'code-search-scratch', project);
  mkdirSync(scratch, { recursive: true });
  const repos = remotes.map((r) => ({
    name: r.name,
    path: join(scratch, r.name),
    language: r.language ?? '',
    cloneUrl: r.cloneUrl,
  }));
  const indexer = new KnowledgeIndexer();
  await indexer.buildKB(project, repos, opts.config, opts);
  return indexer.embedChunks(project, opts.config, opts);
}

export async function indexFromPath(
  projectName: string,
  directoryPath: string,
  opts?: {
    onProgress?: (msg: string) => void;
    onDetailedProgress?: (progress: IndexProgress) => void;
    force?: boolean;
    /** Explicit config — overrides the default project-yaml/env lookup. */
    config?: KnowledgeConfig;
  },
): Promise<IndexStats> {
  const log = opts?.onProgress ?? (() => {});
  log(`Scanning ${directoryPath} for repos...`);
  const repos = await traceMemory('discover', log, async () => discoverRepos(directoryPath));
  if (repos.length === 0) throw new Error(`No git repos found in ${directoryPath}`);
  log(`Discovered ${repos.length} repos`);
  const indexer = new KnowledgeIndexer();
  const config = opts?.config ?? loadKnowledgeConfig(projectName);
  return indexer.indexProject(projectName, repos, config, opts);
}

function formatEta(seconds: number): string {
  if (seconds < 0) return '...';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s`;
}

// ---------------------------------------------------------------------------
// Convenience: get a ready-to-use retriever for an already-indexed project
// ---------------------------------------------------------------------------

/**
 * Load an existing index and return a configured HybridRetriever with
 * query routing. Caller may pass an explicit config to bypass the
 * project-yaml/env lookup (P2 entry point).
 *
 * Cross-cutting safety: validates that the configured embedding provider
 * matches what was used at index time. On mismatch, throws a hard error
 * before any vector search runs — silent vector-space drift is the
 * canonical "results are garbage and there's no error" symptom.
 */
/**
 * Retriever cache. Building a retriever opens LanceDB + SQLite, reads every
 * repo's index_meta, and loads the query router — seconds of work that used to
 * run on EVERY query (getRetriever was called per search). We build it once per
 * (project, embedding-space) and reuse it; the embedding space is in the key so
 * a config change to the embedder rebuilds rather than serving a mismatched
 * store. Promises are cached so concurrent first-hits share one build.
 *
 * Invalidated by {@link invalidateRetriever} when a reindex writes new data (the
 * writer serve process); read-only replicas that don't reindex in-process get
 * freshness separately (Step 2 — checkoutLatest).
 */
interface RetrieverCacheEntry {
  retriever: Promise<HybridRetriever>;
  fingerprint: string; // on-disk index fingerprint at build time
  checkedAt: number;   // last freshness check (ms epoch)
  replacing?: Promise<void>; // a retriever for a newer index, building
}
const retrieverCache = new Map<string, RetrieverCacheEntry>();

/** How long a replaced retriever stays open, so searches already holding it
 *  can finish before its SQLite handle closes. */
const RETIRED_RETRIEVER_CLOSE_MS = 30_000;

/**
 * How often a cached retriever re-checks whether the on-disk index changed.
 * The in-process writer invalidates its own cache on reindex (immediate); a
 * READ-ONLY replica (separate process sharing the same volume) can't be
 * invalidated that way, so it relies on this TTL check to notice the writer's
 * reindex and rebuild. 0 disables. env: CODE_SEARCH_RETRIEVER_TTL_MS.
 */
export function retrieverFreshnessMs(): number {
  const ms = parseInt(process.env.CODE_SEARCH_RETRIEVER_TTL_MS ?? '', 10);
  return Number.isFinite(ms) && ms >= 0 ? ms : 30_000;
}
const RETRIEVER_FRESHNESS_MS = retrieverFreshnessMs();

function retrieverCacheKey(project: string, config: KnowledgeConfig): string {
  const e = config.embedding;
  return `${project}::${e.provider}:${e.model ?? ''}:${e.dimensions ?? ''}::${JSON.stringify(config.retrieval)}`;
}

/** Cheap change-signal for a project's index. Primary: the `index_generation`
 *  blob the writer bumps after every cycle — works on EVERY backend (a Mongo
 *  findOne / a local file read) and is what lets remote read replicas notice a
 *  reindex without a redeploy. Fallback for indexes written before the
 *  generation blob existed: mtimes of the local LanceDB dir + system-graph
 *  sqlite (meaningful on the fs backend only). */
export async function indexFingerprint(basePath: string, blobs: BlobStorePort): Promise<string> {
  try {
    const gen = await blobs.getJson<{ generation?: number }>('index_generation');
    if (gen?.generation !== undefined) return `gen:${gen.generation}`;
  } catch { /* fall through to local mtimes */ }
  const mt = (p: string): number => { try { return statSync(p).mtimeMs; } catch { return 0; } };
  return `${mt(join(basePath, 'lancedb'))}:${mt(join(basePath, 'system_graph.sqlite'))}`;
}

/** Chunks sampled per embed run for nprobes calibration probes. */
const CALIBRATION_PROBES = 100;

/** Blob of real search queries to calibrate nprobes on: a JSON array of
 *  strings. Optional; without it, query-like texts from chunks are used. */
export const CALIBRATION_QUERIES_KEY = 'calibration_queries.json';

/** The real calibration queries (trimmed, deduplicated), or null when there
 *  are none — an unreadable or malformed file is logged and ignored. */
async function readCalibrationQueries(blobs: BlobStorePort, log: (msg: string) => void): Promise<string[] | null> {
  let raw: unknown;
  try {
    raw = await blobs.getJson<unknown>(CALIBRATION_QUERIES_KEY);
  } catch (err) {
    log(`${CALIBRATION_QUERIES_KEY} is unreadable (${err instanceof Error ? err.message : String(err)}); calibrating on sampled probes`);
    return null;
  }
  if (raw == null) return null;
  const queries = Array.isArray(raw)
    ? [...new Set(raw.filter((q): q is string => typeof q === 'string').map((q) => q.trim()).filter(Boolean))]
    : [];
  if (queries.length === 0) {
    log(`${CALIBRATION_QUERIES_KEY} has no queries (expected a JSON array of strings); calibrating on sampled probes`);
    return null;
  }
  return queries;
}

/** Query-like texts for nprobes calibration, from sampled chunks: the entity
 *  name as typed (identifier queries), split into lowercase words, or the
 *  first line of a comment in the chunk (natural-language queries). Short
 *  texts like these embed away from code chunks, as real queries do. */
function calibrationProbeTexts(chunks: CodeChunk[]): string[] {
  return chunks.map((c, i) => {
    const name = c.entityName!;
    const words = splitIdentifiers(name).replace(/_/g, ' ').toLowerCase();
    if (i % 3 === 0) return name;
    if (i % 3 === 1) return words;
    const comment = c.content.split('\n')
      .map((l) => l.trim().match(/^(?:\/\/+|#+|\/\*+|\*+)\s*(.{12,})/)?.[1])
      .find(Boolean);
    return comment?.replace(/\*\/\s*$/, '').trim() || words;
  });
}

/** nprobes probe queries for a side-index fold-in: the real queries when
 *  there are any, else query-like texts from a seeded sample of named chunks
 *  across repos (as embedChunks tops its probes up). */
async function sideIndexCalibration(
  storage: StorageBundle,
  config: KnowledgeConfig,
  log: (msg: string) => void,
): Promise<{ probes: () => Promise<number[][]>; calibrationKey: string }> {
  const realQueries = await readCalibrationQueries(storage.blobs, log);
  const embedProbes = async (texts: string[]): Promise<number[][]> =>
    (await embedSkippingBlocked(createEmbeddingProvider(config.embedding), texts, () => {}))
      .filter((v): v is number[] => v !== null);
  return {
    calibrationKey: calibrationKey({ realQueriesHash: realQueries ? contentHash(JSON.stringify(realQueries)).slice(0, 12) : undefined }),
    probes: async () => {
      if (realQueries) return embedProbes(realQueries);
      const probeChunks: CodeChunk[] = [];
      let named = 0;
      let seed = 0x2545f491;
      const rand = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
      const names = await indexedRepoNames(storage.blobs);
      for (let i = names.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [names[i], names[j]] = [names[j], names[i]];
      }
      for (const name of names) {
        for await (const c of iterateRepoChunks(storage.blobs, [name])) {
          if (!c.entityName || c.entityName.length < 4) continue;
          named++;
          if (probeChunks.length < CALIBRATION_PROBES) probeChunks.push(c);
          else {
            const j = Math.floor(rand() * named);
            if (j < CALIBRATION_PROBES) probeChunks[j] = c;
          }
        }
        if (named >= CALIBRATION_PROBES * 20) break;
      }
      return probeChunks.length > 0 ? embedProbes(calibrationProbeTexts(probeChunks)) : [];
    },
  };
}

/** Bump the change-signal read replicas poll on their freshness TTL. Written
 *  after every completed write phase (buildKB, embedChunks) — non-fatal, the
 *  in-process invalidate still covers the writer's own cache. */
async function bumpIndexGeneration(blobs: BlobStorePort, where: string, log: (msg: string) => void, run: RunTrace): Promise<void> {
  try {
    await blobs.putJson('index_generation', { generation: Date.now(), updatedAt: new Date().toISOString() });
    run.bumps++;
    log(`index generation bumped (${where})`);
  } catch (err) {
    console.error(`[knowledge-core] index_generation bump failed (read replicas will not refresh until redeploy): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** maintainVectorIndex with its stage lines (vector index build/retrain, optimize,
 *  calibration) and the optimize rewrite line going to the run's log. */
async function maintainWithTrace(
  vectorStore: StorageBundle['vectors'],
  blobs: BlobStorePort,
  opts: Omit<Parameters<typeof maintainVectorIndex>[2], 'log'>,
  log: (msg: string) => void,
): ReturnType<typeof maintainVectorIndex> {
  const store = vectorStore as { lastOptimize?: OptimizeStats | null; logger?: (msg: string) => void };
  store.lastOptimize = null;
  store.logger = log;
  try {
    return await maintainVectorIndex(vectorStore, blobs, { ...opts, log });
  } finally {
    store.logger = undefined;
  }
}

/** `side` (a side-index run): its own optimize stats, and a trailing field naming the kind of run. */
function logRunSummary(log: (msg: string) => void, run: RunTrace, rowsWritten: number, rowsDeleted: number, vectorStore: StorageBundle['vectors'], side?: Pick<SideRunOutcome, 'optimized' | 'kind'>): void {
  const optimized = side ? side.optimized : (vectorStore as { lastOptimize?: OptimizeStats | null }).lastOptimize ?? null;
  log(
    `index run ${run.label}: ${((Date.now() - run.start) / 1000).toFixed(1)}s; changed repos ${run.changedRepos}; ` +
    `rows written ${rowsWritten}, deleted ${rowsDeleted}; optimize ${optimized ? 'yes' : 'no'}; ` +
    `rewrote ${((optimized?.rewroteBytes ?? 0) / 1024 ** 3).toFixed(3)} GB; generation bumps ${run.bumps}${side ? `; ${side.kind}` : ''}`,
  );
}

/** Non-fs backends only: the sqlite system graph is produced on local scratch
 *  by the writer and shipped as a blob artifact; readers pull it back through
 *  the graph thunk (resolveStorage). Non-fatal — on failure readers keep the
 *  previously-uploaded graph. (Whole-file buffer: acceptable for the graph's
 *  size class; a streaming put needs a fromFile port extension.) */
async function uploadSystemGraphIfRemote(
  storage: StorageBundle,
  basePath: string,
  log: (m: string) => void,
): Promise<void> {
  if (storage.blobs instanceof FsBlobStore) return;
  const localPath = join(basePath, 'system_graph.sqlite');
  if (!existsSync(localPath)) return;
  try {
    await storage.blobs.putBytes('system_graph.sqlite', readFileSync(localPath));
    log('Uploaded system_graph.sqlite to the blob backend');
    // On a remote backend the local copy is writer scratch — the blob store is
    // the durable home (readers pull it to their cache dir). Discard it so a
    // remote deployment leaves zero durable artifacts on the local fs.
    rmSync(localPath, { force: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[knowledge-core] system graph upload failed (readers keep the previous graph): ${msg.slice(0, 160)}`);
  }
}

/** Repo names that carry KB artifacts. fs fast-path: shallow top-level dir
 *  scan (readRepoIndexMeta returns null for non-repo entries — same as the
 *  prior readdirSync walk). Non-fs backends derive names from a blob list
 *  (a metadata query), keyed on index_meta.json. */
async function listRepoNames(storage: StorageBundle): Promise<string[]> {
  if (storage.blobs instanceof FsBlobStore) {
    try {
      if (!existsSync(storage.basePath)) return [];
      return readdirSync(storage.basePath);
    } catch {
      return [];
    }
  }
  const names = new Set<string>();
  try {
    for (const key of await storage.blobs.list('')) {
      const m = /^([^/]+)\/index_meta\.json$/.exec(key);
      if (m) names.add(m[1]);
    }
  } catch { /* unreadable */ }
  return [...names];
}

export async function getRetriever(
  project: string,
  configOverride?: KnowledgeConfig,
): Promise<HybridRetriever> {
  const config = configOverride ?? loadKnowledgeConfig(project);
  const key = retrieverCacheKey(project, config);
  const basePath = getKnowledgeBasePath(project);
  const entry = retrieverCache.get(key);
  const freshnessBlobs = resolveStorage(project, config).blobs;
  if (entry) {
    const now = Date.now();
    if (RETRIEVER_FRESHNESS_MS === 0 || now - entry.checkedAt < RETRIEVER_FRESHNESS_MS) {
      return entry.retriever; // within TTL — serve cached, no storage touch
    }
    // TTL elapsed: one cheap generation read; rebuild ONLY if the index
    // actually advanced (the sole writer reindexed). Steady state = one small
    // read every TTL. The rebuild runs in the background: this search, and
    // every one until the new retriever is ready, uses the current one.
    const changed = await readerFingerprint(project, basePath, freshnessBlobs) !== entry.fingerprint;
    entry.checkedAt = now;
    if (changed) void replaceRetriever(key, project, config);
    return entry.retriever;
  }
  const fingerprint = await readerFingerprint(project, basePath, freshnessBlobs);
  const building = buildRetriever(project, config);
  const created = { retriever: building, fingerprint, checkedAt: Date.now() };
  retrieverCache.set(key, created);
  // A retriever bound to a snapshot is as fresh as that snapshot.
  building.then((r) => { if (r.snapshot) created.fingerprint = snapshotFingerprint(r.snapshot.generation); }, () => {});
  // Evict a failed build so a transient error doesn't poison the cache forever.
  building.catch(() => { const e = retrieverCache.get(key); if (e && e.retriever === building) retrieverCache.delete(key); });
  return building;
}

/**
 * Build a retriever for the index as it is now and swap it in for the cached
 * one, which keeps serving until then; resolves once the new one serves (or
 * its build failed, leaving the old one). Nothing cached: builds one. A
 * cluster worker's warm-up after an index run, so no search waits on it.
 */
export async function refreshRetriever(project: string, configOverride?: KnowledgeConfig): Promise<void> {
  const config = configOverride ?? loadKnowledgeConfig(project);
  const key = retrieverCacheKey(project, config);
  // A replacement already building may predate this index: let it finish,
  // then build another.
  await retrieverCache.get(key)?.replacing;
  if (!retrieverCache.has(key)) {
    await getRetriever(project, config);
    return;
  }
  await replaceRetriever(key, project, config);
}

/** One background rebuild per cached retriever: build, then swap it in, close
 *  the old one once searches holding it are done, and drop the graph tools'
 *  shared store (same index generation). A failed build keeps the old one;
 *  the next freshness check retries. */
function replaceRetriever(key: string, project: string, config: KnowledgeConfig): Promise<void> {
  const entry = retrieverCache.get(key);
  if (!entry) return Promise.resolve();
  entry.replacing ??= (async () => {
    // Read before building, so a cycle that lands during the build is caught
    // by the next check.
    const fingerprint = await readerFingerprint(project, getKnowledgeBasePath(project), resolveStorage(project, config).blobs);
    const building = buildRetriever(project, config);
    const built = await building.catch(() => null);
    if (!built) {
      entry.replacing = undefined;
      return;
    }
    if (retrieverCache.get(key) !== entry) { // invalidated meanwhile
      built.close();
      return;
    }
    retrieverCache.set(key, {
      retriever: building,
      fingerprint: built.snapshot ? snapshotFingerprint(built.snapshot.generation) : fingerprint,
      checkedAt: Date.now(),
    });
    await invalidateGraphStores(project);
    setTimeout(() => { entry.retriever.then((r) => r.close()).catch(() => { /* ignore */ }); }, RETIRED_RETRIEVER_CLOSE_MS).unref();
  })();
  return entry.replacing;
}

/**
 * Drop cached retrievers (closing their SQLite handles) so the next query
 * rebuilds against fresh index data. Called after an in-process reindex. No arg
 * = clear all projects. (Read replicas refresh via the freshness TTL instead.)
 */
export async function invalidateRetriever(project?: string): Promise<void> {
  const entries = [...retrieverCache.entries()].filter(([k]) => !project || k.startsWith(`${project}::`));
  for (const [k, e] of entries) {
    retrieverCache.delete(k);
    try { (await e.retriever).close(); } catch { /* already closed / build failed */ }
  }
  // The shared graph-store cache follows the same reindex lifecycle.
  await invalidateGraphStores(project);
}

async function buildRetriever(
  project: string,
  config: KnowledgeConfig,
): Promise<HybridRetriever> {
  // All storage (vectors / blobs / graph) resolves through the bundle so the
  // retriever serves fs/LanceDB-local AND object-store deployments alike. Note:
  // the freshness fingerprint in getRetriever stats the LOCAL layout — on a
  // remote backend it degrades to invalidate-on-reindex only.
  const storage = resolveStorage(project, config);
  const basePath = storage.basePath;

  // Load vector store. Side index on: bound to one snapshot (the host's
  // current generation, or the manifest's tables pinned), until a manifest exists.
  const bound = sideIndexOn() ? await bindReader(project, config, storage.blobs) : null;
  const vectorStore = bound?.store ?? storage.vectors;
  await vectorStore.init();
  // The probe count the writer calibrated for this index (vector_index.json,
  // or the snapshot's copy of it), if the current method measured it.
  vectorStore.setCalibratedNprobes(calibratedNprobes(bound?.snapshot.vectorIndex ?? await readVectorIndexHealth(storage.blobs)));

  // Open the system-graph store for graph-augmented retrieval. It prefers
  // system_graph.sqlite (org scale, bounded slice queries) and falls back to
  // the legacy JSON for small/old indexes; null if neither exists → retrieval
  // runs vector + BM25 only. This replaces loading the whole graph into an
  // in-memory graphology graph per query — which at org scale either didn't
  // exist (only the sqlite is written) or was multi-GB to parse.
  const graphStore = await storage.graph();

  // Create embedding provider for query-time embedding
  const embedder = createEmbeddingProvider(config.embedding);

  // Vector-space safety: refuse to run if the index was embedded with a
  // different provider, model or dimension than the current config resolves
  // to. Garbage results from silent space mismatch are worse than a hard error.
  // Every search swap runs this too, so the fs backend reads without blocking:
  // getJson reads synchronously, and every repo's index_meta.json (1,571 files,
  // 59.5 MB at org scale) kept a worker from answering for 0.3–7 s.
  const blobs = storage.blobs;
  try {
    for (const entry of await listRepoNames(storage)) {
      const meta = blobs instanceof FsBlobStore
        ? await blobs.getJsonNonBlocking<RepoIndexMeta>(`${entry}/index_meta.json`).catch(() => null)
        : await readRepoIndexMeta(basePath, entry, blobs);
      if (!meta) continue;
      const built =
        (meta.embeddingProvider && meta.embeddingProvider !== 'pending' && meta.embeddingProvider !== embedder.name && `provider "${meta.embeddingProvider}"`) ||
        (meta.embeddingModel !== undefined && embedder.model !== undefined && meta.embeddingModel !== embedder.model && `model "${meta.embeddingModel}"`) ||
        (meta.embeddingDimensions !== undefined && meta.embeddingDimensions !== embedder.dimensions && `${meta.embeddingDimensions} dimensions`);
      if (built) {
        throw new Error(
          `[knowledge-core] Vector-space mismatch for repo "${entry}": ` +
          `index built with ${built} but retrieval is using "${embedder.name}" model "${embedder.model ?? ''}" (${embedder.dimensions} dimensions). ` +
          `Reindex with force, or revert the config change ` +
          `(CODE_SEARCH_EMBEDDING_PROVIDER / _MODEL / _DIMENSIONS or config.embedding).`,
        );
      }
    }
  } catch (err) {
    // Only re-throw the explicit mismatch error; ignore IO errors.
    if (err instanceof Error && err.message.startsWith('[knowledge-core] Vector-space mismatch')) throw err;
  }

  // Create reranker (ollama by default, graceful fallback)
  let reranker = null;
  try {
    const { createReranker } = await import('./reranker.js');
    reranker = createReranker(config.retrieval.reranker);
  } catch {
    // Reranker module unavailable — proceed without
  }

  // Create query router (WS-8) — routes queries to relevant repos. Only when
  // auto-routing is on: the retriever never consults it otherwise, and building
  // it parses profile_embeddings.json synchronously (tens of MB at org scale),
  // blocking a worker at every retriever swap.
  let queryRouter = null;
  if (AUTO_ROUTE_REPOS) {
    try {
      queryRouter = await createQueryRouter(project, embedder, config);
      if (queryRouter) {
        console.error(`[knowledge] Query router ready (${queryRouter.repoCount} repo profiles)`);
      }
    } catch {
      // Query routing unavailable — search all repos
    }
  }

  const retriever = new HybridRetriever(vectorStore, embedder, graphStore, {
    maxChunks: config.retrieval.maxChunks,
    maxTokens: config.retrieval.maxTokens,
    hybridWeights: config.retrieval.hybridWeights,
  }, reranker, queryRouter);
  if (bound) {
    const generation = bound.snapshot.generation;
    retriever.snapshot = {
      generation,
      commits: bound.snapshot.commits,
      // One rebuild however many searches lost the snapshot at once: a cached
      // retriever on another generation is used as it is.
      rebind: async () => {
        const key = retrieverCacheKey(project, config);
        const current = await getRetriever(project, config);
        if (current.snapshot?.generation !== generation) return current;
        await replaceRetriever(key, project, config);
        return getRetriever(project, config);
      },
    };
  }
  return retriever;
}

/** The freshness fingerprint of the index readers of `project` would bind to
 *  now: side index on with a snapshot, its generation (the host's current
 *  one in host mode); otherwise indexFingerprint. */
async function readerFingerprint(project: string, basePath: string, blobs: BlobStorePort): Promise<string> {
  if (sideIndexOn()) {
    const snap = await currentSnapshot(project, blobs).catch(() => null);
    if (snap) return snapshotFingerprint(snap.generation);
  }
  return indexFingerprint(basePath, blobs);
}
