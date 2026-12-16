/**
 * Side index fold-in: move the side rows of
 * the published snapshot into main, run the vector-index step on main (the
 * optimize that rewrites its indexes and prunes the versions older than the
 * published manifests' (the only optimize of main in a fold-in), and a
 * retrain or recalibration only when allowed), then clear the side. Every write is a new, unpublished table
 * version: readers stay on the published snapshot until the caller publishes.
 */

import type { BlobStorePort } from '../storage/ports.js';
import type { VectorIndexHealth } from '../types.js';
import type { VectorStore } from '../vector-store.js';
import { VECTOR_INDEX_KEY, maintainVectorIndex } from '../vector-index-maintenance.js';
import { SIDE_FOLD_ATTEMPT_KEY, sideCrash } from './manifest.js';
import type { SideManifest } from './manifest.js';
import { foldPruneCutoff, openPinned } from './rollback.js';

const FOLD_ADD_ROWS = 4096;
const RETRAIN_BACKOFF_MS = 24 * 3_600_000;

/** `side_fold_attempt.json`: written when a fold-in starts, deleted when it is
 *  published. One left by a crashed heavy fold-in backs the retrain off for
 *  24 h from when that fold-in started. */
export interface FoldAttempt { startedAt: string; heavy: boolean }

/** A blob store whose vector_index.json is held in memory: the fold-in's
 *  record only becomes vector_index.json once the fold-in is published. */
function capturingBlobs(inner: BlobStorePort, initial: VectorIndexHealth | null): { blobs: BlobStorePort; record: () => VectorIndexHealth | null } {
  let record = initial;
  const blobs = Object.create(inner) as BlobStorePort;
  blobs.getJson = async <T>(key: string): Promise<T | null> => (key === VECTOR_INDEX_KEY ? (record as T | null) : inner.getJson<T>(key));
  blobs.putJson = async (key: string, value: unknown): Promise<void> => {
    if (key === VECTOR_INDEX_KEY) record = value as VectorIndexHealth;
    else await inner.putJson(key, value);
  };
  blobs.delete = async (key: string): Promise<void> => {
    if (key === VECTOR_INDEX_KEY) record = null;
    else await inner.delete(key);
  };
  return { blobs, record: () => record };
}

/** Record the start of a fold-in; returns whether a retrain is backed off. */
export async function startFoldAttempt(blobs: BlobStorePort, heavy: boolean, now: Date, log: (msg: string) => void): Promise<boolean> {
  const prev = await blobs.getJson<FoldAttempt>(SIDE_FOLD_ATTEMPT_KEY).catch(() => null);
  const prevStart = prev ? Date.parse(prev.startedAt) : NaN;
  const backoff = !!prev?.heavy && now.getTime() - prevStart < RETRAIN_BACKOFF_MS;
  if (prev) log(`side index: a fold-in started at ${prev.startedAt}${prev.heavy ? ' (heavy)' : ''} did not finish${backoff ? '; retrain backed off for 24 h from then' : ''}`);
  // A backed-off attempt keeps the crashed one's start, so the back-off ends 24 h after it.
  await blobs.putJson(SIDE_FOLD_ATTEMPT_KEY, backoff ? prev : ({ startedAt: now.toISOString(), heavy } satisfies FoldAttempt));
  return backoff;
}

export interface FoldResult {
  /** Side rows moved into main. */
  moved: number;
  /** The vector-index record after the step (published with the fold-in). */
  vectorIndex: VectorIndexHealth | null;
}

/** Steps 2-4 of a fold-in, on `main` and `side` rolled back to `g`. */
export async function foldSideIntoMain(opts: {
  main: VectorStore;
  side: VectorStore;
  g: SideManifest;
  blobs: BlobStorePort;
  heavy: boolean;
  retrainBackoff: boolean;
  calibration?: { probes: () => Promise<number[][]>; calibrationKey: string };
  /** Date.now() when the run's writes began: the prune cutoff allows for the time since. */
  writesStarted: number;
  log: (msg: string) => void;
}): Promise<FoldResult> {
  const { main, side, g, log } = opts;
  const mainTable = main.rawTable();
  const sideAt = await openPinned(side, g.side.version);
  const fields: string[] = (await sideAt.schema()).fields.map((f: { name: string }) => f.name);

  // 2. Move the side rows (ids are unique across the two tables).
  let moved = 0;
  let buffer: Array<Record<string, unknown>> = [];
  const flush = async (): Promise<void> => {
    if (buffer.length === 0) return;
    await mainTable.add(buffer);
    moved += buffer.length;
    buffer = [];
  };
  for await (const batch of sideAt.query().select(fields)) {
    for (const r of batch.toArray()) {
      const row: Record<string, unknown> = {};
      for (const f of fields) row[f] = f === 'vector' ? Array.from(r[f] as ArrayLike<number>) : r[f];
      buffer.push(row);
      if (buffer.length >= FOLD_ADD_ROWS) await flush();
    }
  }
  await flush();
  log(`side index: fold-in moved ${moved} side rows into main`);
  sideCrash('after-fold-add');

  // 3. The vector-index step on main: optimize folds the rows into every
  // index and prunes with the version-cleanup cutoff (one optimize in all: a second one
  // would write every index and the data again); retrain and recalibration
  // only inside the heavy window.
  const shim = capturingBlobs(opts.blobs, g.vectorIndex);
  const allowRetrain = opts.heavy && !opts.retrainBackoff;
  await maintainVectorIndex(main, shim.blobs, {
    rowsWritten: moved,
    rowsDeleted: g.main.deletedRows,
    probes: opts.calibration?.probes,
    calibrationKey: opts.calibration?.calibrationKey,
    allowRetrain,
    allowCalibration: opts.heavy,
    sideIndex: true,
    cleanupOlderThan: foldPruneCutoff(g, new Date(), Date.now() - opts.writesStarted, log),
    log: (msg) => log(msg),
  });
  sideCrash('after-optimize');

  // 4. Clear the side (a new, empty side version).
  await side.rawTable().delete('true');
  sideCrash('after-side-clear');
  return { moved, vectorIndex: shim.record() };
}
