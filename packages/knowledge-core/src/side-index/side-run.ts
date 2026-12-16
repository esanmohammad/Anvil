/**
 * Side index write path (CODE_SEARCH_SIDE_INDEX=1): an index
 * run writes changed repos' chunks into the small `chunks_side`
 * table and deletes their dead rows from `chunks` (tombstones = Lance deletion
 * vectors), never rewriting main's indexes; a fold-in moves the side rows into
 * main inside a window. Every write lands in table versions no reader opens
 * until one atomic manifest publish names them, after a read-back check.
 */

import type { KnowledgeConfig } from '../config.js';
import type { CodeChunk, EmbeddingProvider, IndexStats } from '../types.js';
import type { BlobStorePort, StorageBundle } from '../storage/ports.js';
import type { IndexProgress } from '../indexer.js';
import { createEmbeddingProvider, embedSkippingBlocked, EmbeddingContentBlockedError } from '../embedder.js';
import { cosineSimilarity } from '../query-router.js';
import { VectorStore, chunkToRow, contentHash } from '../vector-store.js';
import type { OptimizeStats } from '../vector-store.js';
import { resolveVectorTarget } from '../storage/resolve.js';
import { VECTOR_INDEX_KEY, readVectorIndexHealth } from '../vector-index-maintenance.js';
import { EMBED_PENDING_KEY, indexedRepoNames, iterateRepoChunks, readEmbedPending, repoChunksKey } from '../repo-chunks.js';
import { readRepoIndexMeta } from '../repo-pipeline.js';
import type { RepoIndexMeta } from '../repo-pipeline.js';
import type { VectorIndexHealth } from '../types.js';
import {
  SIDE_FOLD_ATTEMPT_KEY, SIDE_MANIFEST_KEY, SIDE_TABLE, putJsonAtomically, readSideManifest, sideCrash, sideMutant, writeSideManifest,
} from './manifest.js';
import type { PinnedVersion, SideManifest } from './manifest.js';
import { chunkDigest } from './digest.js';
import {
  NO_PRUNE, mainPruneAfter, nextRecent, openPinned, pinnedVersionOf, pruneMainWhenDue, pruneVersions, restoreTableTo, rollbackToManifest,
} from './rollback.js';
import {
  chunkFileFingerprints, countKeys, differingRepos, indexCoverageProblems, mismatchReason, repoRows, tableFingerprints, verifyScopeRepos,
} from './verify.js';
import type { RepoDiff, RowKey } from './verify.js';
import { QUARANTINE_MAX_SHARE, QUARANTINE_MIN_REPOS, nextQuarantine, quarantineCap, withQuarantine } from './quarantine.js';
import { decideFold } from './triggers.js';
import { foldSideIntoMain, startFoldAttempt } from './fold-in.js';
import { clearFoldSkip, gb, mainDiskBudget, recordFoldSkip } from './disk-budget.js';
import type { FoldResult } from './fold-in.js';

const esc = (s: string): string => s.replace(/'/g, "''");
const MAIN_DELETE_BATCH = 1000;
/** Each (id, contentHash) pair is two conditions; Lance rejects more than 500. */
const SIDE_DELETE_BATCH = 200;
const SIDE_ADD_ROWS = 4096;
const MUTANT5_KEY = 'side_mutant5_tombstones.json';

/** What the indexer hands the side index (indexer.ts embedChunks). */
export interface SideIndexContext {
  project: string;
  config: KnowledgeConfig;
  storage: StorageBundle;
  log: (msg: string) => void;
  report: (p: IndexProgress) => void;
  /** Signal readers (index_generation). */
  bumpGeneration: () => Promise<void>;
  /** nprobes probe queries for a heavy fold-in. */
  calibration: () => Promise<{ probes: () => Promise<number[][]>; calibrationKey: string }>;
  /** The flag-off embed of every repo into main, for an index with no rows yet. */
  embedAll: () => Promise<IndexStats>;
  /** Filled by the run for the indexer's "index run ..." summary line. */
  outcome: SideRunOutcome;
  now?: () => Date;
}

/** What one side run did, for the summary line logged after it (indexer.ts). */
export interface SideRunOutcome {
  rowsWritten: number;
  rowsDeleted: number;
  /** The run's index optimize (the fold-in's on main, else the side's), if one ran. */
  optimized: OptimizeStats | null;
  /** Trailing field of the summary line: 'side run' or 'fold-in (<reason>)'. */
  kind: string;
}

/** A repo whose rows this run rewrites; `commit` null = no longer indexed. */
interface ScopeRepo { repo: string; commit: string | null }

function openStores(ctx: { project: string; config: KnowledgeConfig }): { main: VectorStore; side: VectorStore } {
  const t = resolveVectorTarget(ctx.project, ctx.config);
  return {
    main: new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig),
    side: new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig, { tableName: SIDE_TABLE }),
  };
}

const pinnedOf = (v: PinnedVersion): PinnedVersion => ({ version: v.version, versionTime: v.versionTime });

async function writeVectorIndexRecord(blobs: BlobStorePort, record: VectorIndexHealth | null): Promise<void> {
  if (record) await blobs.putJson(VECTOR_INDEX_KEY, record);
  else if (await blobs.exists(VECTOR_INDEX_KEY)) await blobs.delete(VECTOR_INDEX_KEY);
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** The flag-on body of embedChunks: bootstrap, or roll back unpublished
 *  writes, then fold in when due, then the side run of what changed; at most
 *  one publish. */
export async function runSideIndex(ctx: SideIndexContext): Promise<IndexStats> {
  const started = Date.now();
  const now = ctx.now?.() ?? new Date();
  const { blobs, basePath } = ctx.storage;
  const log = ctx.log;
  let g = await readSideManifest(blobs);
  const { main, side } = openStores(ctx);
  // A corrupt store is dropped and rebuilt only before the side index exists:
  // with a manifest, dropping would lose the pinned versions.
  await main.init(g ? undefined : { healCorrupt: true });
  await side.init();

  let bootstrap = false;
  if (!g) {
    if (!main.rawTable() || (await main.rawTable().countRows()) === 0) {
      log('side index: main has no rows yet; embedding every repo into it first');
      await ctx.embedAll();
      await main.init();
    }
    if (!main.rawTable()) return statsOf(ctx, started, null, 'cached');
    g = await bootstrapBase(main, side, ctx, now);
    bootstrap = true;
  } else {
    await rollbackToManifest(main, side, g, blobs, log);
  }

  const decision = bootstrap ? { fold: false, heavy: false, reason: null } : decideFold(g, now);
  const writesStarted = Date.now();
  const gMainAt = await openPinned(main, g.main.version);
  const gSideAt = await openPinned(side, g.side.version);

  let fold: FoldResult | null = null;
  let preFold: Awaited<ReturnType<typeof tableFingerprints>> | null = null;
  // Open prune debt first (inside the window, within its own smaller budget): it frees the pre-fold copy
  // the fold-in's budget would otherwise count against, so the nightly fold-in can proceed after it.
  if (decision.fold) g = await pruneMainWhenDue(main, g, 0, blobs, log);
  // The fold-in is an optimize of main: it needs the free disk. Short of it the run is a plain side run.
  const budget = decision.fold ? await mainDiskBudget(main, 'fold-in', g.main.deletedRows > 0) : null;
  if (decision.fold && budget && !budget.ok) {
    const reason = `disk budget (need ${gb(budget.needBytes)} GB, free ${gb(budget.freeBytes)} GB)`;
    if (await recordFoldSkip(blobs, 'fold-in', reason, now)) log(`WARN side index: fold-in skipped: ${reason}`);
  } else if (decision.fold) {
    ctx.outcome.kind = `fold-in (${decision.reason})`;
    log(`side index: fold-in (${decision.reason}${decision.heavy ? ', heavy window' : ''}); ${g.side.rows} side rows, ${g.main.deletedRows} main rows deleted since the last`);
    const backoff = await startFoldAttempt(blobs, decision.heavy, now, log);
    preFold = await tableFingerprints(gSideAt, await tableFingerprints(gMainAt));
    fold = await foldSideIntoMain({
      main, side, g, blobs, heavy: decision.heavy, retrainBackoff: backoff,
      calibration: decision.heavy ? await ctx.calibration() : undefined, writesStarted, log,
    });
  }

  const scope = await computeScope(blobs, basePath, g);
  if (scope.length === 0 && !fold && !bootstrap) {
    log('side index: no repo changed since the published snapshot; nothing to publish');
    // A quiet run in the fold window still pays main's prune debt.
    g = await pruneMainWhenDue(main, g, Date.now() - writesStarted, blobs, log);
    if (g.quarantine) {
      // Each quarantined repo is back at its published commit: no longer stale.
      logQuarantine(log, g, nextQuarantine(g, new Map(), now));
      await writeSideManifest(blobs, withQuarantine(g, {}));
    }
    return statsOf(ctx, started, g.vectorIndex, 'cached');
  }
  log(`side index: ${scope.length} repos to update (${scope.filter((s) => s.commit === null).length} removed)`);

  const baseMainV: number = fold ? await main.rawTable().version() : g.main.version;
  const baseSideV: number = fold ? await side.rawTable().version() : g.side.version;
  const baseMainAt = fold ? await main.openTableAt(baseMainV) : gMainAt;
  const baseSideAt = fold ? await side.openTableAt(baseSideV) : gSideAt;
  const gPrev = g;
  let generation = g.generation;
  /** The repos this run publishes: the scope less the quarantined ones. */
  let pubScope = scope;
  let quarantine = gPrev.quarantine ?? {};
  const publish = async (deadMainRows: number, blocked: Map<string, string[]>, early: boolean): Promise<SideManifest> => {
    const mv = await pinnedVersionOf(main.rawTable());
    const sv = await pinnedVersionOf(side.rawTable());
    const commits = { ...gPrev.commits };
    const blockedOut = { ...gPrev.blocked };
    for (const s of pubScope) {
      delete blockedOut[s.repo];
      if (s.commit === null) delete commits[s.repo];
      else commits[s.repo] = s.commit;
    }
    for (const [repo, ids] of blocked) if (ids.length > 0) blockedOut[repo] = ids;
    const publishedAt = new Date();
    const measuredMs = Date.now() - writesStarted;
    const next: SideManifest = {
      format: 1,
      generation: ++generation,
      publishedAt: publishedAt.toISOString(),
      main: { ...mv, rows: await main.rawTable().countRows(), deletedRows: (fold ? 0 : gPrev.main.deletedRows) + deadMainRows },
      side: { ...sv, rows: await side.rawTable().countRows() },
      prev: bootstrap ? null : { main: pinnedOf(gPrev.main), side: pinnedOf(gPrev.side) },
      recent: bootstrap ? [] : nextRecent(gPrev, publishedAt, measuredMs),
      ...(fold
        ? { mainPruneAfter: mainPruneAfter(publishedAt, measuredMs), mainPruneVersion: gPrev.main.version, mainPruneVersionTime: gPrev.main.versionTime }
        : gPrev.mainPruneAfter !== undefined
          ? { mainPruneAfter: gPrev.mainPruneAfter, ...(gPrev.mainPruneVersion !== undefined ? { mainPruneVersion: gPrev.mainPruneVersion } : {}), ...(gPrev.mainPruneVersionTime !== undefined ? { mainPruneVersionTime: gPrev.mainPruneVersionTime } : {}) }
          : {}),
      commits,
      foldEpoch: gPrev.foldEpoch + (fold ? 1 : 0),
      lastFoldAt: fold ? now.toISOString() : gPrev.lastFoldAt,
      vectorIndex: fold ? fold.vectorIndex : gPrev.vectorIndex,
      blocked: blockedOut,
    };
    await writeSideManifest(blobs, withQuarantine(next, quarantine));
    if (early) log(`side index: published generation ${next.generation} before verifying (mutant 3)`);
    return next;
  };

  const diffOpts = {
    main, side, baseMainAt, baseSideAt, reuseFrom: [gMainAt, gSideAt], scope, blobs, config: ctx.config, log,
    sideChanged: !!fold,
    publishEarly: async (deadMainRows: number) => { await publish(deadMainRows, new Map(), true); },
  };
  let diff = await applySideDiff(diffOpts);

  // Verify before publishing: the scope repos by digest, the repos held back
  // by quarantine against the snapshot; after a fold-in, every other repo by
  // (id, contentHash) against the snapshot. Every index of the new side (and
  // of main after a fold-in) must cover its rows: optimizeIndexes swallows its
  // errors, and phrase search reads only indexed rows.
  const verify = async (expected: Map<string, Map<string, number>>, held: Map<string, Map<string, number>>) => {
    const mainNew = await main.openTableAt(await main.rawTable().version());
    const sideNew = await side.openTableAt(await side.rawTable().version());
    const repoDiffs: RepoDiff[] = [...await verifyScopeRepos(mainNew, sideNew, expected), ...await verifyScopeRepos(mainNew, sideNew, held)];
    const systemic = await indexCoverageProblems(mainNew, sideNew, !!fold);
    if (preFold) {
      const post = await tableFingerprints(sideNew, await tableFingerprints(mainNew));
      for (const repo of differingRepos(preFold, post, new Set(pubScope.map((s) => s.repo)))) {
        systemic.push(`${repo}: rows changed by the fold-in`);
      }
    }
    return { repoDiffs, systemic, all: [...systemic, ...repoDiffs.map((d) => d.text)], mainNew, sideNew };
  };
  const logDiffs = (all: string[]): void => {
    for (const d of all.slice(0, 20)) log(`  ${d}`);
  };
  const failRun = async (all: string[], why: string): Promise<never> => {
    log(`WARN side index: systemic verification failure: ${why}; nothing is published`);
    log(`side index: verification failed (${all.length} differences); not publishing, rolling back. First ${Math.min(20, all.length)}:`);
    logDiffs(all);
    await rollbackToManifest(main, side, gPrev, blobs, log);
    throw new Error(`side index: verification failed with ${all.length} differences; nothing published`);
  };

  let v = await verify(diff.expected, new Map());
  const failed = new Map<string, string>();
  if (v.all.length > 0) {
    const repos = [...new Set(v.repoDiffs.map((d) => d.repo))];
    const cap = quarantineCap(scope.length);
    // Only repos newly failing count toward the cap: ones already quarantined stay held without stopping everyone else.
    const newlyFailing = repos.filter((r) => !(r in quarantine));
    if (v.systemic.length > 0) await failRun(v.all, `${v.systemic.length} differences not attributable to a repo`);
    if (newlyFailing.length > cap) await failRun(v.all, `${newlyFailing.length} repos newly failed (${repos.length} in all), more than the cap of ${cap} (max(${QUARANTINE_MIN_REPOS}, ${QUARANTINE_MAX_SHARE * 100}% of ${scope.length} changed repos))`);
    for (const repo of repos) failed.set(repo, await mismatchReason(blobs, v.repoDiffs.find((d) => d.repo === repo)!, v.mainNew, v.sideNew));
    log(`side index: verification failed for ${repos.length} of ${scope.length} repos (${v.all.length} differences); holding them at their published state, publishing the rest. First ${Math.min(20, v.all.length)}:`);
    logDiffs(v.all);
    // Redo the run without them, on the tables as they were before the diff,
    // and check the result again (never trust a subtraction). Vectors this
    // attempt embedded are reused from its side version.
    const failedSideAt = await side.openTableAt(await side.rawTable().version());
    await restoreTableTo(main, baseMainV, 'chunks', log);
    await restoreTableTo(side, baseSideV, 'chunks_side', log);
    pubScope = scope.filter((s) => !failed.has(s.repo));
    if (pubScope.length === 0 && !fold && !bootstrap) {
      // Nothing else to publish (the tables are back at the snapshot, the
      // base of a run without a fold-in): only the quarantine is recorded.
      const q = nextQuarantine(gPrev, failed, new Date());
      logQuarantine(log, gPrev, q);
      const restored = { main: await main.rawTable().version() as number, side: await side.rawTable().version() as number };
      await writeSideManifest(blobs, { ...withQuarantine(gPrev, q.quarantine), restored });
      ctx.outcome.kind += `; quarantined ${failed.size}`;
      log(`side index: nothing published; ${failed.size} repos quarantined at generation ${gPrev.generation}`);
      return statsOf(ctx, started, gPrev.vectorIndex, 'cached');
    }
    const held = new Map<string, Map<string, number>>();
    for (const repo of failed.keys()) {
      const rows = [...await repoRows(gMainAt, repo), ...await repoRows(gSideAt, repo)];
      held.set(repo, countKeys(rows.map((r) => `${r.id}\u0000${r.digest}`)));
    }
    diff = await applySideDiff({ ...diffOpts, scope: pubScope, reuseFrom: [gMainAt, gSideAt, failedSideAt] });
    v = await verify(diff.expected, held);
    if (v.all.length > 0) await failRun(v.all, 'the check of the run without the quarantined repos failed too');
  }

  const q = nextQuarantine(gPrev, failed, new Date());
  quarantine = q.quarantine;
  const published = await publish(diff.deadMainRows, diff.blocked, false);
  logQuarantine(log, gPrev, q);
  if (failed.size > 0) ctx.outcome.kind += `; quarantined ${failed.size}`;
  ctx.outcome.rowsWritten = diff.added + (fold?.moved ?? 0);
  ctx.outcome.rowsDeleted = diff.deadMainRows + diff.deadSideRows;
  ctx.outcome.optimized = (fold ? main.lastOptimize : null) ?? side.lastOptimize;
  sideCrash('after-rename-before-signal');
  await ctx.bumpGeneration();
  // Image rollback safety: an older image's first run then does a full
  // diff pass. buildKB's lists are applied (the scope rule covers them).
  await blobs.putJson(EMBED_PENDING_KEY, { all: true, repos: [], removed: [] });
  if (await blobs.exists('deleted_files.json')) await blobs.putText('deleted_files.json', '[]');
  if (fold) {
    await writeVectorIndexRecord(blobs, fold.vectorIndex);
    if (await blobs.exists(SIDE_FOLD_ATTEMPT_KEY)) await blobs.delete(SIDE_FOLD_ATTEMPT_KEY);
    await clearFoldSkip(blobs, 'fold-in');
  }
  await recordEmbeddingSpace(blobs, pubScope, diff.embedder);
  // Prune only now, with a cutoff taken before the prune starts, 1 h and
  // the writes' duration older than the previous manifest's versions. A
  // fold-in already pruned main inside its own optimize, so only the
  // side is pruned here; main is pruned by the first run in the fold window
  // past its protection window (below).
  await pruneVersions([side], published, Date.now() - writesStarted, log);
  // The pre-fold main copy leaves once its window is over, not at the next fold-in.
  if (!fold) await pruneMainWhenDue(main, published, Date.now() - writesStarted, blobs, log);
  log(`side index: published generation ${published.generation}: main v${published.main.version} (${published.main.rows} rows, ${published.main.deletedRows} deleted since the last fold-in), side v${published.side.version} (${published.side.rows} rows); ${diff.added} rows added (${diff.reused} reused by content, ${diff.blockedCount} blocked), ${diff.deadMainRows} main rows and ${diff.deadSideRows} side rows deleted`);
  return statsOf(ctx, started, published.vectorIndex, diff.embedder.name, diff.embedder.dimensions);
}

/** WARN lines for the repos a run quarantined, kept quarantined and released. */
function logQuarantine(log: (msg: string) => void, g: SideManifest, q: ReturnType<typeof nextQuarantine>): void {
  for (const [repo, e] of Object.entries(q.quarantine)) {
    const at = e.lastGoodCommit ? `commit ${e.lastGoodCommit.slice(0, 12)}` : 'no published rows';
    if (q.added.includes(repo)) log(`WARN side index: quarantined repo ${repo}: its changes failed verification (${e.reason}); held at ${at}`);
    else log(`WARN side index: repo ${repo} still quarantined (failure ${e.failures}, stale since ${e.firstFailedAt}, held at ${at}): ${e.reason}`);
  }
  for (const repo of q.released) {
    const e = g.quarantine![repo];
    log(`WARN side index: released repo ${repo} (quarantined since ${e.firstFailedAt}, ${e.failures} failed runs): it is up to date again`);
  }
}

/** The first manifest's content (not yet published): main as it is, an empty
 *  side, and the commit of every repo whose rows in main match its chunk
 *  file by (id, contentHash). Repos that don't match are left out of
 *  `commits`, so the run's diff takes them; repos main holds that are no
 *  longer indexed are in `commits`, so the diff deletes them. */
async function bootstrapBase(main: VectorStore, side: VectorStore, ctx: SideIndexContext, now: Date): Promise<SideManifest> {
  const { blobs, basePath } = ctx.storage;
  const log = ctx.log;
  log('side index: no manifest yet; bootstrapping from the main table');
  await main.ensureFtsIndex();
  await main.ensureScalarIndexes();
  if (await main.hasUnindexedRows()) await main.optimizeIndexes();
  await side.createEmptyTable(await main.rawTable().schema());
  // The empty side gets main's FTS, ngram and scalar indexes now: a phrase
  // query on a table without its inverted index throws, which would fail the
  // merged search of every reader when no run has written the side yet.
  await side.ensureFtsIndex();
  await side.ensureScalarIndexes();

  const indexed = await indexedRepoNames(blobs);
  const inMain = await tableFingerprints(main.rawTable());
  const inFiles = await chunkFileFingerprints(blobs, indexed);
  const mismatched = new Set(differingRepos(inMain, inFiles));
  const indexedSet = new Set(indexed);
  const commits: Record<string, string> = {};
  for (const repo of indexed) {
    if (!mismatched.has(repo)) commits[repo] = (await readRepoIndexMeta(basePath, repo, blobs))?.lastIndexedSha ?? '';
  }
  for (const repo of inMain.keys()) if (!indexedSet.has(repo)) commits[repo] = '';
  const stray = [...inMain.keys()].filter((r) => !indexedSet.has(r)).length;
  log(`side index: bootstrap check: ${indexed.length - [...mismatched].filter((r) => indexedSet.has(r)).length} of ${indexed.length} repos match their chunk files; ${[...mismatched].filter((r) => indexedSet.has(r)).length} are updated by this run, ${stray} repos no longer indexed are removed`);
  const mt = main.rawTable();
  return {
    format: 1,
    generation: 0,
    publishedAt: now.toISOString(),
    main: { ...(await pinnedVersionOf(mt)), rows: await mt.countRows(), deletedRows: 0 },
    side: { ...(await pinnedVersionOf(side.rawTable())), rows: 0 },
    prev: null,
    commits,
    foldEpoch: 0,
    lastFoldAt: null,
    vectorIndex: await readVectorIndexHealth(blobs),
    blocked: {},
  };
}

/** Repos whose indexed commit differs from the snapshot's, repos the snapshot
 *  holds that buildKB removed, repos indexed but not in it, and repos
 *  buildKB re-chunked since the last publish (embed_pending: a same-commit
 *  re-chunk, e.g. a new chunk-id scheme). Independent of deleted_files.json,
 *  so a crashed run's work is picked up again.
 *
 *  A repo is "removed" only when buildKB removed it (embed_pending.removed, or
 *  its index_meta and chunk file are gone), never because it is absent from
 *  index_stats.json: a missing, truncated or empty rollup must not turn every
 *  repo into a removed one. */
async function computeScope(blobs: BlobStorePort, basePath: string, g: SideManifest): Promise<ScopeRepo[]> {
  const indexed = await indexedReposOrThrow(blobs, g);
  const pending = await readEmbedPending(blobs);
  const hint = new Set(pending.repos);
  const out: ScopeRepo[] = [];
  for (const repo of indexed) {
    const sha = (await readRepoIndexMeta(basePath, repo, blobs))?.lastIndexedSha ?? '';
    if (!Object.hasOwn(g.commits, repo) || g.commits[repo] !== sha || hint.has(repo)) out.push({ repo, commit: sha });
  }
  const indexedSet = new Set(indexed);
  const removed = new Set(pending.removed);
  for (const repo of Object.keys(g.commits)) {
    if (indexedSet.has(repo)) continue;
    const gone = removed.has(repo) || (!(await blobs.exists(repoChunksKey(repo))) && !(await readRepoIndexMeta(basePath, repo, blobs)));
    if (gone) out.push({ repo, commit: null });
  }
  return out;
}

/** The repos of index_stats.json, or an error when it is missing, unreadable,
 *  or lists nothing while the snapshot holds repos (as embedAllChunks does). */
async function indexedReposOrThrow(blobs: BlobStorePort, g: SideManifest): Promise<string[]> {
  let stats: { repos?: Array<{ name: string }> } | null;
  try {
    stats = await blobs.getJson<{ repos?: Array<{ name: string }> }>('index_stats.json');
  } catch (err) {
    throw new Error(`side index: index_stats.json is unreadable (${err instanceof Error ? err.message : String(err)}); refusing to run, since every repo would look removed. Run Build KB first.`);
  }
  if (!stats) throw new Error('side index: index_stats.json is missing; refusing to run, since every repo would look removed. Run Build KB first.');
  const names = (stats.repos ?? []).map((r) => r.name);
  const held = Object.keys(g.commits).length;
  if (names.length === 0 && held > 0) {
    throw new Error(`No chunks found — run Build KB first (index_stats.json lists no repos, but the published snapshot holds ${held}).`);
  }
  return names;
}

// ---------------------------------------------------------------------------
// The diff and its writes
// ---------------------------------------------------------------------------

interface DiffResult {
  /** repo → expected (id\0digest) multiset after the writes. */
  expected: Map<string, Map<string, number>>;
  blocked: Map<string, string[]>;
  deadMainRows: number;
  deadSideRows: number;
  added: number;
  reused: number;
  blockedCount: number;
  embedder: EmbeddingProvider;
}

const inc = (m: Map<string, number>, k: string, by = 1): void => {
  const n = (m.get(k) ?? 0) + by;
  if (n === 0) m.delete(k);
  else m.set(k, n);
};

/** Desired chunk of a scope repo, by its position in the chunk file. */
interface Desired { id: string; digest: string; contentHash: string; filePath: string }

async function applySideDiff(o: {
  main: VectorStore;
  side: VectorStore;
  /** What the two tables hold now (the rows the diff is against). */
  baseMainAt: any;
  baseSideAt: any;
  /** Pinned handles whose rows' vectors can be reused by content. */
  reuseFrom: any[];
  scope: ScopeRepo[];
  blobs: BlobStorePort;
  config: KnowledgeConfig;
  log: (msg: string) => void;
  /** The side table changed already (a fold-in cleared it). */
  sideChanged: boolean;
  publishEarly: (deadMainRows: number) => Promise<void>;
}): Promise<DiffResult> {
  const mutant = sideMutant();
  const tomb5 = mutant === 5 ? new Set(await o.blobs.getJson<string[]>(MUTANT5_KEY) ?? []) : null;
  const tombKey = (repo: string, path: string, ch: string): string => `${repo}\u0000${path}\u0000${ch}`;

  const expected = new Map<string, Map<string, number>>();
  const addIdx = new Map<string, Set<number>>();
  const deadMainIds: string[] = [];
  const removedRepos: string[] = [];
  const deadSide = new Map<string, { id: string; contentHash: string }>();
  let deadMainRows = 0;
  let deadSideRows = 0;

  // Plan: per id, main keeps its rows only when they are exactly the desired
  // ones and the side holds none; otherwise main's rows of that id are
  // deleted (by id) and the side is made to hold exactly the desired rows.
  for (const { repo, commit } of o.scope) {
    const desired: Desired[] = [];
    if (commit !== null) {
      for await (const c of iterateRepoChunks(o.blobs, [repo])) {
        desired.push({ id: c.id, digest: chunkDigest(c), contentHash: contentHash(c.contextualizedContent), filePath: c.filePath });
      }
    }
    const [mRows, sRows] = await Promise.all([repoRows(o.baseMainAt, repo), repoRows(o.baseSideAt, repo)]);
    const groups = new Map<string, { d: number[]; m: RowKey[]; s: RowKey[] }>();
    const group = (id: string) => {
      let gr = groups.get(id);
      if (!gr) groups.set(id, (gr = { d: [], m: [], s: [] }));
      return gr;
    };
    desired.forEach((d, i) => group(d.id).d.push(i));
    for (const r of mRows) group(r.id).m.push(r);
    for (const r of sRows) group(r.id).s.push(r);

    const want = new Map<string, number>();
    const adds = new Set<number>();
    for (const [id, gr] of groups) {
      const dDigests = countKeys(gr.d.map((i) => desired[i].digest));
      const mDigests = countKeys(gr.m.map((r) => r.digest));
      const mainExact = gr.s.length === 0 && dDigests.size === mDigests.size
        && [...dDigests].every(([k, n]) => mDigests.get(k) === n);
      if (mainExact) {
        for (const i of gr.d) inc(want, `${id}\u0000${desired[i].digest}`);
        continue;
      }
      if (gr.m.length > 0) {
        deadMainRows += gr.m.length;
        if (commit !== null) deadMainIds.push(id);
        if (tomb5) for (const r of gr.m) tomb5.add(tombKey(repo, r.filePath, r.contentHash));
      }
      // Side rows that match a desired row stay; the rest are dead. A side
      // delete goes by (id, contentHash), so a kept row sharing a dead row's
      // pair goes too and is added again.
      const left = new Map(dDigests);
      const keptDigests = new Map<string, number>();
      const deadPairs = new Set<string>();
      for (const r of gr.s) {
        if ((left.get(r.digest) ?? 0) > 0) {
          inc(left, r.digest, -1);
          inc(keptDigests, r.digest);
        } else {
          deadSideRows++;
          deadPairs.add(r.contentHash);
          deadSide.set(`${id}\u0000${r.contentHash}`, { id, contentHash: r.contentHash });
          if (tomb5) tomb5.add(tombKey(repo, r.filePath, r.contentHash));
        }
      }
      for (const i of gr.d) {
        const d = desired[i];
        if ((keptDigests.get(d.digest) ?? 0) > 0 && !deadPairs.has(d.contentHash)) {
          inc(keptDigests, d.digest, -1);
        } else {
          adds.add(i);
        }
        inc(want, `${id}\u0000${d.digest}`);
      }
    }
    if (tomb5) {
      for (const i of [...adds]) {
        const d = desired[i];
        if (tomb5.has(tombKey(repo, d.filePath, d.contentHash))) {
          adds.delete(i);
          inc(want, `${d.id}\u0000${d.digest}`, -1);
        }
      }
    }
    if (commit === null) removedRepos.push(repo);
    expected.set(repo, want);
    addIdx.set(repo, adds);
  }
  if (tomb5) await o.blobs.putJson(MUTANT5_KEY, [...tomb5]);

  // 1. Main deletes (tombstones), by repo for removed repos, else by id.
  const mainTable = o.main.rawTable();
  for (const repo of removedRepos) await mainTable.delete(`repoName = '${esc(repo)}'`);
  for (let i = 0; i < deadMainIds.length; i += MAIN_DELETE_BATCH) {
    if (mutant === 1 && i === 0) continue; // mutant: one delete batch skipped
    await mainTable.delete(`id IN (${deadMainIds.slice(i, i + MAIN_DELETE_BATCH).map((id) => `'${esc(id)}'`).join(', ')})`);
  }
  sideCrash('after-main-delete');
  if (mutant === 3) await o.publishEarly(deadMainRows);

  // 2. Side deletes, by (id, contentHash).
  const sideTable = o.side.rawTable();
  const pairs = [...deadSide.values()];
  if (mutant !== 2) {
    for (let i = 0; i < pairs.length; i += SIDE_DELETE_BATCH) {
      await sideTable.delete(pairs.slice(i, i + SIDE_DELETE_BATCH)
        .map((p) => `(id = '${esc(p.id)}' AND contentHash = '${esc(p.contentHash)}')`)
        .join(' OR '));
    }
  }

  // 3. Embed and add, reusing vectors by content.
  const addTotal = [...addIdx.values()].reduce((n, s) => n + s.size, 0);
  const emb = new AddEmbedder(o.config, o.reuseFrom, o.log, addTotal);
  const blocked = new Map<string, string[]>();
  let added = 0;
  let buffer: Array<ReturnType<typeof chunkToRow>> = [];
  const flush = async (): Promise<void> => {
    if (buffer.length === 0) return;
    await sideTable.add(buffer);
    added += buffer.length;
    buffer = [];
  };
  for (const { repo } of o.scope) {
    const adds = addIdx.get(repo)!;
    if (adds.size === 0) continue;
    let batch: CodeChunk[] = [];
    const run = async (): Promise<void> => {
      const vectors = await emb.vectors(batch);
      batch.forEach((c, k) => {
        const v = vectors[k];
        if (v) buffer.push(chunkToRow({ ...c, embedding: v }));
        else {
          const ids = blocked.get(repo) ?? [];
          ids.push(c.id);
          blocked.set(repo, ids);
          inc(expected.get(repo)!, `${c.id}\u0000${chunkDigest(c)}`, -1);
        }
      });
      batch = [];
      if (buffer.length >= SIDE_ADD_ROWS) await flush();
    };
    let i = 0;
    for await (const c of iterateRepoChunks(o.blobs, [repo])) {
      if (adds.has(i++)) batch.push(c);
      if (batch.length >= emb.batchSize) await run();
    }
    if (batch.length > 0) await run();
  }
  await flush();
  sideCrash('after-side-add');

  // 4. Fold the adds into the side's FTS and scalar indexes (phrase search
  // sees only indexed rows) and prune old side versions.
  if (o.sideChanged || pairs.length > 0 || added > 0) {
    await o.side.ensureFtsIndex();
    await o.side.ensureScalarIndexes();
    await o.side.optimizeIndexes({ cleanupOlderThan: NO_PRUNE }); // pruned after the publish
  }
  sideCrash('after-side-optimize');

  return {
    expected,
    blocked,
    deadMainRows,
    deadSideRows,
    added,
    reused: emb.reused,
    blockedCount: [...blocked.values()].reduce((n, ids) => n + ids.length, 0),
    embedder: emb.embedder,
  };
}

/** Embeds the chunks a run adds: a vector any pinned row holds for the same
 *  text is reused (renames and moves cost no embedding call), once the first
 *  reuse is confirmed to be in the provider's current embedding space; a
 *  text the provider refuses as blocked is skipped (returned as null). */
class AddEmbedder {
  readonly embedder: EmbeddingProvider;
  readonly batchSize: number;
  reused = 0;
  private sameSpace?: Promise<boolean>;
  private blockedCount = 0;
  private readonly maxBlocked: number;

  constructor(config: KnowledgeConfig, private readonly reuseFrom: any[], private readonly log: (msg: string) => void, addTotal: number) {
    this.embedder = createEmbeddingProvider(config.embedding);
    const n = parseInt(process.env.CODE_SEARCH_EMBEDDING_BATCH_SIZE ?? '', 10);
    this.batchSize = Number.isFinite(n) && n > 0 ? n : this.embedder.name === 'ollama' ? 10 : 128;
    this.maxBlocked = Math.max(50, Math.ceil(addTotal * 0.01));
  }

  private async known(hashes: string[]): Promise<Map<string, number[]>> {
    const found = new Map<string, number[]>();
    const valid = [...new Set(hashes)].filter((h) => /^[0-9a-f]{64}$/.test(h));
    for (const t of this.reuseFrom) {
      const missing = valid.filter((h) => !found.has(h));
      for (let i = 0; i < missing.length; i += 1000) {
        const rows = await t.query()
          .where(`contentHash IN (${missing.slice(i, i + 1000).map((h) => `'${h}'`).join(', ')})`)
          .select(['contentHash', 'vector'])
          .toArray();
        for (const r of rows) if (!found.has(r.contentHash)) found.set(r.contentHash, Array.from(r.vector as ArrayLike<number>));
      }
    }
    return found;
  }

  async vectors(chunks: CodeChunk[]): Promise<Array<number[] | null>> {
    const texts = chunks.map((c) => c.contextualizedContent);
    const hashes = texts.map(contentHash);
    const known = await this.known(hashes);
    const vectors: Array<number[] | undefined> = hashes.map((h) => known.get(h));
    const hit = vectors.findIndex(Boolean);
    if (hit >= 0) {
      const stored = vectors[hit]!;
      this.sameSpace ??= this.embedder.embed([texts[hit]]).then(
        ([v]) => v.length === stored.length && cosineSimilarity(v, stored) > 0.99,
        (err: unknown) => {
          if (err instanceof EmbeddingContentBlockedError) return false;
          throw err;
        },
      );
      if (!(await this.sameSpace)) vectors.fill(undefined);
    }
    this.reused += vectors.filter(Boolean).length;
    const missing = vectors.flatMap((v, i) => (v ? [] : [i]));
    const out: Array<number[] | null> = vectors.map((v) => v ?? null);
    if (missing.length > 0) {
      const fresh = await embedSkippingBlocked(this.embedder, missing.map((i) => texts[i]), (k, reason) => {
        const c = chunks[missing[k]];
        this.log(`  Skipped ${c.repoName}/${c.filePath}:${c.startLine}-${c.endLine}: the embedding provider blocked it (${reason})`);
        if (++this.blockedCount > this.maxBlocked) {
          throw new Error(`${this.blockedCount} chunks blocked by the embedding provider, more than the ${this.maxBlocked} a run skips: a provider policy change, not a few files, is the likely cause, so the run fails.`);
        }
      });
      missing.forEach((i, k) => { out[i] = fresh[k]; });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Bookkeeping shared with the flag-off path
// ---------------------------------------------------------------------------

/** Record the embedding space on the repos this run wrote (as embedChunks does). */
async function recordEmbeddingSpace(blobs: BlobStorePort, scope: ScopeRepo[], embedder: EmbeddingProvider): Promise<void> {
  for (const { repo, commit } of scope) {
    if (commit === null) continue;
    const key = `${repo}/index_meta.json`;
    try {
      const meta = await blobs.getJson<RepoIndexMeta>(key);
      if (meta) {
        meta.embeddingProvider = embedder.name;
        meta.embeddingModel = embedder.model;
        meta.embeddingDimensions = embedder.dimensions;
        meta.lastIndexedAt = new Date().toISOString();
        await blobs.putJson(key, meta);
      }
    } catch { /* ok */ }
  }
  try {
    const rollup = await blobs.getJson<Record<string, unknown>>('index_stats.json');
    if (rollup) await putJsonAtomically(blobs, 'index_stats.json', { ...rollup, embeddingProvider: embedder.name, lastIndexed: new Date().toISOString() });
  } catch { /* optimization only */ }
}

async function statsOf(
  ctx: SideIndexContext,
  started: number,
  vectorIndex: VectorIndexHealth | null,
  embeddingProvider: string,
  embeddingDimensions = 0,
): Promise<IndexStats> {
  const s = await ctx.storage.blobs
    .getJson<{ repos?: Array<{ name: string; chunkCount?: number }>; totalChunks?: number; totalTokens?: number; crossRepoEdges?: number }>('index_stats.json')
    .catch(() => null);
  ctx.report({ phase: 'done', message: 'Side index updated', percent: 100, etaSeconds: 0 });
  return {
    project: ctx.project,
    repos: (s?.repos ?? []).map((r) => ({ name: r.name, chunkCount: r.chunkCount ?? 0, language: '' })),
    totalChunks: s?.totalChunks ?? 0,
    totalTokens: s?.totalTokens ?? 0,
    embeddingProvider,
    embeddingDimensions,
    crossRepoEdges: s?.crossRepoEdges ?? 0,
    lastIndexed: new Date().toISOString(),
    indexDurationMs: Date.now() - started,
    ...(vectorIndex ? { vectorIndex } : {}),
  };
}

// ---------------------------------------------------------------------------
// Flag switched off with a manifest present
// ---------------------------------------------------------------------------

/** Flag off and a manifest exists: roll back unpublished writes, fold the
 *  side into main (normal, never heavy), check every repo's rows are
 *  unchanged, then delete the manifest and the side table, so the flag-off
 *  path resumes on a main that holds everything. Flag off and no manifest:
 *  one existence check, nothing else. */
export async function retireSideIndexIfPresent(ctx: {
  project: string;
  config: KnowledgeConfig;
  storage: StorageBundle;
  log: (msg: string) => void;
}): Promise<void> {
  const { blobs } = ctx.storage;
  if (!(await blobs.exists(SIDE_MANIFEST_KEY))) return;
  const g = await readSideManifest(blobs);
  if (!g) return;
  const now = new Date();
  const log = ctx.log;
  log('side index: the flag is off but a manifest exists; retiring the side index');
  const { main, side } = openStores(ctx);
  await main.init();
  await side.init();
  // The fold-in is an optimize of main: check the disk before the rollback and the scans, so a short disk fails fast.
  const budget = await mainDiskBudget(main, 'fold-in', g.main.deletedRows > 0);
  if (budget && !budget.ok) {
    const reason = `disk budget (need ${gb(budget.needBytes)} GB, free ${gb(budget.freeBytes)} GB)`;
    if (await recordFoldSkip(blobs, 'fold-in', reason, now)) log(`WARN side index retire: fold-in skipped: ${reason}`);
    throw new Error(`side index retire: fold-in skipped: ${reason}; not retired`);
  }
  await rollbackToManifest(main, side, g, blobs, log);
  const pre = await tableFingerprints(await openPinned(side, g.side.version), await tableFingerprints(await openPinned(main, g.main.version)));
  const fold = await foldSideIntoMain({
    main, side, g, blobs, heavy: false, retrainBackoff: true, writesStarted: Date.now(), log,
  });
  const post = await tableFingerprints(await main.openTableAt(await main.rawTable().version()));
  const bad = differingRepos(pre, post);
  if (bad.length > 0) {
    await rollbackToManifest(main, side, g, blobs, log);
    throw new Error(`side index retire: ${bad.length} repos' rows changed by the fold-in (first: ${bad.slice(0, 5).join(', ')}); not retired`);
  }
  await writeVectorIndexRecord(blobs, fold.vectorIndex);
  // The point of no return: main holds every row; the flag-off path reads it.
  await blobs.delete(SIDE_MANIFEST_KEY);
  try { await side.dropTable(); } catch (e) { log(`side index retire: could not drop ${SIDE_TABLE} (${e instanceof Error ? e.message : e}); left in place, unused`); }
  if (await blobs.exists(SIDE_FOLD_ATTEMPT_KEY)) await blobs.delete(SIDE_FOLD_ATTEMPT_KEY);
  const pending = await readEmbedPending(blobs);
  await blobs.putJson(EMBED_PENDING_KEY, { all: true, repos: pending.repos, removed: pending.removed });
  log('side index retired');
}
