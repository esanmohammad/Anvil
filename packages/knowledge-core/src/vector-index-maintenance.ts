/**
 * Vector-index lifecycle on the write path: decides when the IVF index is
 * built, left alone, or retrained, and records its training + health in the
 * `vector_index.json` blob.
 *
 * optimize() folds appended rows into the existing centroids but never
 * re-fits them, so as the table grows or churns the partitions drift away from
 * the data (bigger partitions ⇒ slower probes; stale centroids ⇒ lower recall,
 * worse for IVF_PQ whose codebook is frozen too). The writer therefore counts
 * rows written since the last training and retrains in place once that reaches
 * `trainedRows × ratio` (default 0.3: 30% growth or turnover).
 *
 * The table is the source of truth for whether an index exists; the blob only
 * carries what the table can't tell us (training size, rows since). One vector
 * table and one writer per project (the existing sole-writer invariant).
 */

import type { VectorIndexHealth } from './types.js';
import type { BlobStorePort, VectorIndexState, VectorIndexType, VectorStorePort } from './storage/ports.js';
import { calibrateNprobes } from './vector-recall.js';
import type { RecallProbe } from './vector-recall.js';
import { pinnedNprobes } from './vector-store.js';
import { traceMemory } from './memory-trace.js';

export const VECTOR_INDEX_KEY = 'vector_index.json';

/** A retrain that started but never completed (OOM kill, crash, or a caught
 *  failure) is not retried for this long, so a retrain that can't fit doesn't
 *  take down every writer run. */
const RETRAIN_BACKOFF_MS = 24 * 3_600_000;

/** Mean recall@10 (vs an exact scan) at which calibration stops adding probes
 *  even if the curve is still rising: the probe count never exceeds the
 *  fewest that reach it. */
const TARGET_RECALL = 0.95;
/** The knee of the recall curve, where calibration stops below the target: the
 *  fewest probes with at least `minRecall` where doubling the probes (and the
 *  vector-search work) would add less than `gain` recall@10. */
const KNEE = { minRecall: 0.9, gain: 0.02 };
/** The calibration method. A record calibrated another way (absent key:
 *  before the knee) is not used by readers, and the next run recalibrates
 *  afresh. */
const CALIBRATION_METHOD = 'knee-v1';
/** Recalibrate nprobes once rows written since the last calibration reach this
 *  share of the table. optimize() files new rows under the existing
 *  centroids, so rows unlike the training data (new repos) spread over
 *  partitions their queries don't probe, and recall drops long before a
 *  retrain is due (0.61 on such rows after 0.9× growth in a test). Rewritten
 *  rows count too, as they do toward a retrain: a rewrite can move the data
 *  as much as new rows. A calibration costs one exact scan per probe query,
 *  so not every run; an attempt that fails waits for the next 10% too. */
const RECALIBRATE_GROWTH = 0.1;
/** Default share of trainedRows written since the training that retrains the
 *  index. Stale centroids cost recall at a given probe count long before the
 *  table doubles (nprobes 474 for 0.95 at +37% on a 2M-row index). */
const DEFAULT_RETRAIN_RATIO = 0.3;

/** The probe-query source part of a calibration key: real queries (their
 *  hash, so an edit recalibrates) or sampled chunks. */
export function calibrationKey(source: { realQueriesHash?: string }): string {
  return `${CALIBRATION_METHOD}:${source.realQueriesHash ? `real-${source.realQueriesHash}` : 'sampled'}`;
}

/** The calibrated probe count readers should use: only one the current method
 *  measured (an older method's, like the fewest probes reaching 0.95 on
 *  sampled probes, can be far off the knee; the default applies until the
 *  next run recalibrates). */
export function calibratedNprobes(health: VectorIndexHealth | null | undefined): number | undefined {
  return health?.calibrationKey?.startsWith(`${CALIBRATION_METHOD}:`) ? health.nprobes : undefined;
}

export type VectorIndexAction = 'ensure' | 'retrain' | 'backoff' | 'none';

export interface VectorIndexPlan {
  action: VectorIndexAction;
  /** Why a retrain is (or would be) due. */
  reason?: 'untracked' | 'type-change' | 'growth';
}

/** `CODE_SEARCH_VECTOR_RETRAIN_RATIO`: retrain once rows written since the last
 *  training reach `trainedRows × ratio`. Default 0.3; 0 disables retraining
 *  (except for a configured index-type change). */
export function vectorRetrainRatio(): number {
  const n = parseFloat(process.env.CODE_SEARCH_VECTOR_RETRAIN_RATIO ?? '');
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETRAIN_RATIO;
}

/** Pure decision: what the writer should do with the vector index this run. */
export function planVectorIndex(
  meta: VectorIndexHealth | null,
  state: VectorIndexState | null,
  opts: { ratio: number; rowsWritten: number; desiredType: VectorIndexType; now: number },
): VectorIndexPlan {
  if (!state) return { action: 'none' };
  if (!state.index) return { action: 'ensure' };

  // A configured index-type change always retrains; ratio 0 turns off the
  // untracked and growth retrains.
  let reason: VectorIndexPlan['reason'];
  const liveType = state.index.indexType;
  if ((liveType === 'IVF_FLAT' || liveType === 'IVF_PQ') && liveType !== opts.desiredType) {
    reason = 'type-change';
  } else if (opts.ratio > 0 && meta?.trainedRows == null) {
    reason = 'untracked';
  } else if (opts.ratio > 0 && meta?.trainedRows != null
    && meta.rowsAddedSinceTrain + opts.rowsWritten >= meta.trainedRows * opts.ratio) {
    reason = 'growth';
  }
  if (!reason) return { action: 'none' };

  const started = meta?.retrainStartedAt ? Date.parse(meta.retrainStartedAt) : NaN;
  const trained = meta?.trainedAt ? Date.parse(meta.trainedAt) : NaN;
  const unfinished = Number.isFinite(started) && !(trained >= started);
  if (unfinished && opts.now - started < RETRAIN_BACKOFF_MS) return { action: 'backoff', reason };
  return { action: 'retrain', reason };
}

/** An optimize under a prune cutoff slower than this is logged as a WARN. */
export const OPTIMIZE_SLOW_MS = 30 * 60_000;

export async function readVectorIndexHealth(blobs: BlobStorePort): Promise<VectorIndexHealth | null> {
  try {
    return await blobs.getJson<VectorIndexHealth>(VECTOR_INDEX_KEY);
  } catch {
    return null;
  }
}

/**
 * Run the vector-index step of a writer cycle: build / retrain as planned,
 * optimize (fold appends, compact, prune), then record training + health.
 * `rowsWritten` = rows added to the table this run. `probes` supplies the
 * probe-query embeddings to calibrate nprobes against (calibrateNprobes: the
 * knee of the recall curve, capped at TARGET_RECALL). It calibrates afresh
 * when the index was (re)trained this run, was never calibrated, was
 * calibrated by another method or probe-query set (`calibrationKey`); and
 * after RECALIBRATE_GROWTH since the last calibration, never below the count
 * it chose. Only a change recalibrates: a server start on its own does not
 * (it re-measured the same index for ~18 min at org scale). Non-fatal throughout — failures are logged and recorded in
 * `lastError`; a failed retrain keeps the old index and the counter. Returns
 * the record, or null when there is no vector index (no table, or below
 * minRows).
 */
export async function maintainVectorIndex(
  vectors: VectorStorePort,
  blobs: BlobStorePort,
  opts: {
    rowsWritten: number;
    /** Rows deleted this run (> 0: the table changed even with nothing written). */
    rowsDeleted?: number;
    log?: (msg: string) => void;
    ratio?: number;
    minRows?: number;
    probes?: () => Promise<number[][]>;
    /** Where `probes` come from (calibrationKey()); default: sampled chunks. */
    calibrationKey?: string;
    /** false: a due retrain is deferred (the counters keep growing) — the side
     *  index's fold-ins outside the heavy window. Default true. */
    allowRetrain?: boolean;
    /** false: a due nprobes calibration is deferred likewise. Default true. */
    allowCalibration?: boolean;
    /** Side-index fold-in: record rowsDeletedSinceTrain, and skip calibration
     *  when CODE_SEARCH_VECTOR_NPROBES pins the probe count. */
    sideIndex?: boolean;
    /** Passed to optimize(): prune versions older than this (default: the
     *  retention window). The side index keeps the versions readers pin. */
    cleanupOlderThan?: Date;
  },
): Promise<VectorIndexHealth | null> {
  const log = opts.log ?? ((msg: string) => console.error(`[knowledge-core] ${msg}`));
  const save = async (record: VectorIndexHealth): Promise<void> => {
    try {
      await blobs.putJson(VECTOR_INDEX_KEY, record);
    } catch (err) {
      log(`vector index record write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const readState = (): Promise<VectorIndexState | null> => vectors.vectorIndexState().catch(() => null);

  const meta = await readVectorIndexHealth(blobs);
  const plan = planVectorIndex(meta, await readState(), {
    ratio: opts.ratio ?? vectorRetrainRatio(),
    rowsWritten: opts.rowsWritten,
    desiredType: vectors.desiredVectorIndexType(),
    now: Date.now(),
  });

  const record: VectorIndexHealth = {
    ...meta,
    rowsAddedSinceTrain: (meta?.rowsAddedSinceTrain ?? 0) + opts.rowsWritten,
    // An older record calibrated at its training, so its count starts there.
    rowsAddedSinceCalibration: (meta?.rowsAddedSinceCalibration ?? meta?.rowsAddedSinceTrain ?? 0) + opts.rowsWritten,
    checkedAt: new Date().toISOString(),
  };
  if (opts.sideIndex) record.rowsDeletedSinceTrain = (meta?.rowsDeletedSinceTrain ?? 0) + (opts.rowsDeleted ?? 0);
  delete record.lastError;
  let outcome: string = plan.action === 'backoff' ? `retrain (${plan.reason}) backed off — last attempt at ${meta?.retrainStartedAt} did not finish` : '';

  if (plan.action === 'retrain' && opts.allowRetrain === false) {
    record.retrainDeferredSince ??= new Date().toISOString();
    outcome = `retrain (${plan.reason}) due, deferred to the heavy window (since ${record.retrainDeferredSince})`;
  } else if (plan.action !== 'backoff') {
    delete record.retrainDeferredSince;
  }
  if (plan.action === 'ensure' || (plan.action === 'retrain' && opts.allowRetrain !== false)) {
    if (plan.action === 'retrain') {
      record.retrainStartedAt = new Date().toISOString();
      await save(record);
    }
    const result = await traceMemory(`vector index ${plan.action === 'retrain' ? 'retrain' : 'build'}`, log, () => vectors.ensureVectorIndex({ minRows: opts.minRows, retrain: plan.action === 'retrain' }));
    if (result.status === 'built' || result.status === 'retrained') {
      Object.assign(record, {
        indexType: result.indexType,
        numPartitions: result.numPartitions,
        trainedRows: result.rows,
        trainedAt: new Date().toISOString(),
        rowsAddedSinceTrain: 0,
      });
      if (opts.sideIndex) record.rowsDeletedSinceTrain = 0;
      delete record.retrainStartedAt;
      await save(record);
      outcome = result.status === 'retrained' ? `retrained (${plan.reason}) in ${result.durationMs}ms` : `built in ${result.durationMs}ms`;
    } else if (result.status === 'failed') {
      record.lastError = result.error;
      outcome = `${plan.action === 'retrain' ? `retrain (${plan.reason})` : 'build'} failed`;
    }
  }

  // Fold appends into every index + compact + prune — even with no vector
  // index yet (FTS/scalar indexes and fragments need it too). optimize()
  // rewrites every index whether or not anything changed (several GB at 1M
  // rows, kept for the retention window), so a run that wrote, deleted and
  // trained nothing, and left no row unindexed, skips it. A run that wrote
  // rows can't leave them to a later optimize: phrase search (PhraseQuery)
  // sees only indexed rows (unindexed-reads.test.ts), and full-text search
  // scans the unindexed ones, ~7 ms a query per 1k rows (200k-row table).
  const trained = record.trainedAt !== meta?.trainedAt;
  const idle = opts.rowsWritten === 0 && !opts.rowsDeleted && !trained && !(await vectors.hasUnindexedRows());
  if (!idle) {
    const optimizeStarted = Date.now();
    await traceMemory('optimize (fold appends into every index, compact, prune)', log, () => vectors.optimizeIndexes(
      opts.cleanupOlderThan ? { cleanupOlderThan: opts.cleanupOlderThan } : undefined,
    ));
    // Lance turns the cutoff into an age when optimize() starts, so a slow optimize prunes later than asked
    // (the 1 h margin absorbs it): say so before it gets near the margin.
    const tookMs = Date.now() - optimizeStarted;
    if (opts.cleanupOlderThan && tookMs > OPTIMIZE_SLOW_MS) {
      log(`WARN optimize with a prune cutoff took ${Math.round(tookMs / 60_000)} min (over ${OPTIMIZE_SLOW_MS / 60_000} min): the cutoff moved later by that much; the margin is 1 h`);
    }
  }

  const after = await readState();
  if (!after) {
    // State unreadable (transient I/O) — keep the record rather than dropping
    // it, which would cost an untracked retrain on the next run.
    if (!meta && record.trainedRows == null) return null;
    record.lastError ??= 'vector index state unreadable';
    await save(record);
    return record;
  }
  if (!after.index) {
    if (meta) {
      try { await blobs.delete(VECTOR_INDEX_KEY); } catch { /* stale record only */ }
    }
    return null;
  }
  Object.assign(record, {
    indexType: after.index.indexType,
    numIndexedRows: after.index.numIndexedRows,
    numUnindexedRows: after.index.numUnindexedRows,
    checkedAt: new Date().toISOString(),
  });

  // Calibrate after optimize, so every row is indexed and the probes see the
  // partitions readers will search.
  const probeStore = vectors as unknown as Partial<RecallProbe>;
  const key = opts.calibrationKey ?? calibrationKey({});
  const realQueries = key.includes(':real-');
  const sinceCalibration = record.rowsAddedSinceCalibration ?? 0;
  const trigger = record.nprobes == null ? 'first'
    : trained ? 'training'
    : record.calibrationKey !== key ? 'method'
    : sinceCalibration >= RECALIBRATE_GROWTH * after.rowCount ? 'growth'
    : null;
  if (!trigger) delete record.calibrationDeferredSince;
  const pinnedProbes = pinnedNprobes();
  if (trigger && opts.sideIndex && pinnedProbes) {
    // It can't change what searches use, and costs one exact scan per probe.
    outcome = `${outcome ? `${outcome}; ` : ''}nprobes calibration (${trigger}) skipped: CODE_SEARCH_VECTOR_NPROBES=${pinnedProbes} pins the probe count`;
  } else if (trigger && opts.allowCalibration === false) {
    record.calibrationDeferredSince ??= new Date().toISOString();
    outcome = `${outcome ? `${outcome}; ` : ''}nprobes calibration (${trigger}) due, deferred to the heavy window (since ${record.calibrationDeferredSince})`;
  } else if (opts.probes && trigger && probeStore.vectorSearchIds && probeStore.vectorSearchExactIds) {
    delete record.calibrationDeferredSince;
    if (trigger === 'growth') record.rowsAddedSinceCalibration = 0; // a failed attempt waits for the next growth too
    // Between trainings the partitions only gain rows, so the probes needed
    // never shrink — and sampled probes come mostly from the repos a run
    // changed, so fit alone they could drop the count earlier repos need.
    const floored = trigger === 'growth';
    try {
      const queries = await opts.probes();
      if (queries.length > 0) {
        const started = Date.now();
        const maxNprobes = record.numPartitions ?? Math.max(1, Math.round(Math.sqrt(after.rowCount)));
        const pinned = pinnedNprobes();
        const c = await traceMemory('nprobes calibration', log, () => calibrateNprobes(probeStore as RecallProbe, queries, {
          k: 10,
          target: TARGET_RECALL,
          knee: KNEE,
          maxNprobes,
          minNprobes: floored ? Math.min(record.nprobes!, maxNprobes) : 1,
          alsoMeasure: pinned ? [pinned] : [],
        }));
        Object.assign(record, {
          nprobes: c.nprobes,
          calibratedRecall: c.recall,
          calibrationQueries: queries.length,
          calibrationReason: c.reason,
          calibrationCurve: c.curve,
          calibrationKey: key,
          rowsAddedSinceCalibration: 0,
        });
        const why = {
          first: '',
          training: ', recalibrated after training',
          method: ', recalibrated for a new method or probe queries',
          growth: `, recalibrated after +${sinceCalibration} rows`,
        }[trigger];
        const curve = c.curve.map((p) => `${p.nprobes}:${p.recall.toFixed(2)}/${Math.round(p.ms)}ms`).join(' ');
        const atPin = c.curve.find((p) => p.nprobes === pinned);
        const pin = pinned
          ? `; searches use CODE_SEARCH_VECTOR_NPROBES=${pinned}${atPin ? ` (recall@10 ${atPin.recall.toFixed(3)})` : ''}, not this`
          : '';
        outcome = `${outcome ? `${outcome}; ` : ''}nprobes=${c.nprobes} (${c.reason}, recall@10 ${c.recall.toFixed(3)} on ${queries.length} `
          + `${realQueries ? 'real queries' : 'sampled probes'}, ${Date.now() - started}ms${why}; curve ${curve}${pin})`;
      }
    } catch (err) {
      record.lastError = `nprobes calibration failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  await save(record);

  const since = record.trainedRows
    ? `+${record.rowsAddedSinceTrain} since training on ${record.trainedRows} (${Math.round((record.rowsAddedSinceTrain / record.trainedRows) * 100)}%)`
    : 'training untracked';
  log(
    `vector index ${record.indexType} partitions=${record.numPartitions ?? '?'} ${since}, ` +
      `unindexed=${record.numUnindexedRows}${outcome ? ` — ${outcome}` : ''}`,
  );
  return record;
}
