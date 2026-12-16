/**
 * Side index: the disk-budget check before any optimize of main.
 * An optimize writes a full copy of every index and rewrites the
 * fragments below the compaction target before its prune frees anything, so a
 * fold-in, a main prune or a retrain starts only when the filesystem holds
 * that much free space. Short of it, the step is skipped: the side keeps
 * growing and readers keep serving main + side, which is correct, only slower.
 */

import { statfs } from 'node:fs/promises';
import type { BlobStorePort } from '../storage/ports.js';
import type { VectorStore } from '../vector-store.js';
import { SIDE_FOLD_SKIP_KEY } from './manifest.js';

/** Free space a fold-in needs, in copies of the live index bytes (an optimize writes one, a retrain one more). */
export const FOLD_DISK_FACTOR = 2;
/** A main prune optimizes once and never retrains: one copy. */
export const PRUNE_DISK_FACTOR = 1;
/** Added on top of the estimate. */
export const FOLD_DISK_MARGIN = 0.1;

/** CODE_SEARCH_FOLD_DISK_FACTOR overrides FOLD_DISK_FACTOR. */
function diskFactor(): number {
  const n = Number(process.env.CODE_SEARCH_FOLD_DISK_FACTOR);
  return Number.isFinite(n) && n > 0 ? n : FOLD_DISK_FACTOR;
}

let freeBytesHook: ((dir: string) => Promise<number>) | null = null;
/** Test seam: replaces the free-space reading (null restores statfs). */
export function setFreeBytesHook(hook: ((dir: string) => Promise<number>) | null): void {
  freeBytesHook = hook;
}

async function freeBytes(dir: string): Promise<number> {
  if (freeBytesHook) return freeBytesHook(dir);
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

export interface DiskBudget { ok: boolean; needBytes: number; freeBytes: number }

/** Bytes an optimize needs: `indexCopies` x live index bytes + the data it rewrites, plus the margin. */
export function diskNeed(fp: { indexBytes: number; smallFragmentBytes: number }, indexCopies: number): number {
  return Math.ceil((indexCopies * fp.indexBytes + fp.smallFragmentBytes) * (1 + FOLD_DISK_MARGIN));
}

/** Whether the disk holding main can take one optimize of it. `step` picks the
 *  index copies (a fold-in: FOLD_DISK_FACTOR; a prune: PRUNE_DISK_FACTOR);
 *  `hasDeletions`: main has deleted rows (compaction rewrites more). null: not
 *  measurable (a remote store, no table, or statfs failed): the step runs. */
export async function mainDiskBudget(main: VectorStore, step: SkippedStep = 'fold-in', hasDeletions = false): Promise<DiskBudget | null> {
  try {
    const fp = await main.optimizeFootprint({ hasDeletions });
    if (!fp) return null;
    const needBytes = diskNeed(fp, step === 'fold-in' ? diskFactor() : PRUNE_DISK_FACTOR);
    const free = await freeBytes(fp.dir);
    return { ok: free >= needBytes, needBytes, freeBytes: free };
  } catch {
    return null;
  }
}

export const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

export type SkippedStep = 'fold-in' | 'main-prune';
/** The status block's `lastSkip`. */
export interface FoldSkip { at: string; kind: SkippedStep; reason: string }
/** `side_fold_skip.json`: the latest skip of each step, until that step runs. */
type SkipFile = Partial<Record<SkippedStep, { at: string; reason: string }>>;

/** The skip file; anything but a valid entry per step (e.g. the first build's single `{at, kind, reason}`) is ignored. */
async function readSkips(blobs: BlobStorePort): Promise<SkipFile> {
  const raw = (await blobs.getJson<Record<string, unknown>>(SIDE_FOLD_SKIP_KEY).catch(() => null)) ?? {};
  const out: SkipFile = {};
  for (const kind of ['fold-in', 'main-prune'] as const) {
    const e = (typeof raw === 'object' ? raw[kind] : undefined) as { at?: unknown; reason?: unknown } | undefined;
    if (e && typeof e === 'object' && typeof e.at === 'string') out[kind] = { at: e.at, reason: typeof e.reason === 'string' ? e.reason : '' };
  }
  return out;
}

/** The most recent skip of either step, or null. */
export async function readFoldSkip(blobs: BlobStorePort): Promise<FoldSkip | null> {
  const all = await readSkips(blobs);
  const latest = (Object.entries(all) as Array<[SkippedStep, { at: string; reason: string }]>).sort((a, b) => b[1].at.localeCompare(a[1].at))[0];
  return latest ? { kind: latest[0], ...latest[1] } : null;
}

/** Record that `kind` was skipped; true when this is the first run of the episode (no earlier skip of `kind` since it last ran): log the WARN then. */
export async function recordFoldSkip(blobs: BlobStorePort, kind: SkippedStep, reason: string, now = new Date()): Promise<boolean> {
  const all = await readSkips(blobs);
  const first = !all[kind];
  all[kind] = { at: now.toISOString(), reason };
  await blobs.putJson(SIDE_FOLD_SKIP_KEY, all).catch(() => {});
  return first;
}

/** The step `kind` ran: drop its skip (the other step's stays). */
export async function clearFoldSkip(blobs: BlobStorePort, kind: SkippedStep): Promise<void> {
  const all = await readSkips(blobs);
  if (!all[kind]) return;
  delete all[kind];
  if (Object.keys(all).length === 0) await blobs.delete(SIDE_FOLD_SKIP_KEY).catch(() => {});
  else await blobs.putJson(SIDE_FOLD_SKIP_KEY, all).catch(() => {});
}
