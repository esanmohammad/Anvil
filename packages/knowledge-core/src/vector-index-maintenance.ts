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
 * `trainedRows × ratio` (default 1: 2× growth or a full turnover).
 *
 * The table is the source of truth for whether an index exists; the blob only
 * carries what the table can't tell us (training size, rows since). One vector
 * table and one writer per project (the existing sole-writer invariant).
 */

import type { VectorIndexHealth } from './types.js';
import type { BlobStorePort, VectorIndexState, VectorIndexType, VectorStorePort } from './storage/ports.js';
import { calibrateNprobes } from './vector-recall.js';
import type { RecallProbe } from './vector-recall.js';

export const VECTOR_INDEX_KEY = 'vector_index.json';

/** A retrain that started but never completed (OOM kill, crash, or a caught
 *  failure) is not retried for this long, so a retrain that can't fit doesn't
 *  take down every writer run. */
const RETRAIN_BACKOFF_MS = 24 * 3_600_000;

/** Mean recall@10 (vs an exact scan) the calibrated probe count must reach. */
const TARGET_RECALL = 0.95;
/** Recalibrate nprobes once rows written since the last calibration reach this
 *  share of the table. optimize() files new rows under the existing
 *  centroids, so rows unlike the training data (new repos) spread over
 *  partitions their queries don't probe, and recall drops long before a
 *  retrain is due (0.61 on such rows after 0.9× growth in a test). Rewritten
 *  rows count too, as they do toward a retrain: a rewrite can move the data
 *  as much as new rows. A calibration costs one exact scan per probe query,
 *  so not every run; an attempt that fails waits for the next 10% too. */
const RECALIBRATE_GROWTH = 0.1;

export type VectorIndexAction = 'ensure' | 'retrain' | 'backoff' | 'none';

export interface VectorIndexPlan {
  action: VectorIndexAction;
  /** Why a retrain is (or would be) due. */
  reason?: 'untracked' | 'type-change' | 'growth';
}

/** `CODE_SEARCH_VECTOR_RETRAIN_RATIO`: retrain once rows written since the last
 *  training reach `trainedRows × ratio`. Default 1; 0 disables retraining
 *  (except for a configured index-type change). */
export function vectorRetrainRatio(): number {
  const n = parseFloat(process.env.CODE_SEARCH_VECTOR_RETRAIN_RATIO ?? '');
  return Number.isFinite(n) && n >= 0 ? n : 1;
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
 * `rowsWritten` = rows added to the table this run. `probes` supplies
 * query-like embeddings to calibrate nprobes against whenever the index was
 * (re)trained this run, has never been calibrated, or grew by
 * RECALIBRATE_GROWTH since the last calibration. Non-fatal throughout —
 * failures are logged and recorded in `lastError`; a failed retrain keeps the
 * old index and the counter. Returns the record, or null when there is no
 * vector index (no table, or below minRows).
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
  delete record.lastError;
  let outcome: string = plan.action === 'backoff' ? `retrain (${plan.reason}) backed off — last attempt at ${meta?.retrainStartedAt} did not finish` : '';

  if (plan.action === 'ensure' || plan.action === 'retrain') {
    if (plan.action === 'retrain') {
      record.retrainStartedAt = new Date().toISOString();
      await save(record);
    }
    const result = await vectors.ensureVectorIndex({ minRows: opts.minRows, retrain: plan.action === 'retrain' });
    if (result.status === 'built' || result.status === 'retrained') {
      Object.assign(record, {
        indexType: result.indexType,
        numPartitions: result.numPartitions,
        trainedRows: result.rows,
        trainedAt: new Date().toISOString(),
        rowsAddedSinceTrain: 0,
      });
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
  // trained nothing, and left no row unindexed, skips it.
  const trained = record.trainedAt !== meta?.trainedAt;
  const idle = opts.rowsWritten === 0 && !opts.rowsDeleted && !trained && !(await vectors.hasUnindexedRows());
  if (!idle) await vectors.optimizeIndexes();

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
  const sinceCalibration = record.rowsAddedSinceCalibration ?? 0;
  const grown = record.nprobes != null && !trained && sinceCalibration >= RECALIBRATE_GROWTH * after.rowCount;
  if (opts.probes && (trained || grown || record.nprobes == null) && probeStore.vectorSearchIds && probeStore.vectorSearchExactIds) {
    if (grown) record.rowsAddedSinceCalibration = 0; // a failed attempt waits for the next growth too
    try {
      const queries = await opts.probes();
      if (queries.length > 0) {
        const started = Date.now();
        const maxNprobes = record.numPartitions ?? Math.max(1, Math.round(Math.sqrt(after.rowCount)));
        // Between trainings the partitions only gain rows, so the probes needed
        // never shrink — and a run's probes come mostly from the repos it
        // changed, so fit alone they could drop the count earlier repos need.
        const c = await calibrateNprobes(probeStore as RecallProbe, queries, {
          k: 10, target: TARGET_RECALL, maxNprobes, minNprobes: grown ? Math.min(record.nprobes!, maxNprobes) : 1,
        });
        const growth = grown ? `, recalibrated after +${sinceCalibration} rows` : '';
        Object.assign(record, { nprobes: c.nprobes, calibratedRecall: c.recall, calibrationQueries: queries.length, rowsAddedSinceCalibration: 0 });
        outcome = `${outcome ? `${outcome}; ` : ''}nprobes=${c.nprobes} (recall@10 ${c.recall.toFixed(3)} on ${queries.length} probes, ${Date.now() - started}ms${growth})`;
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
