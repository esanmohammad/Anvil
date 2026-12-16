/**
 * Side index (CODE_SEARCH_SIDE_INDEX=1): the generation manifest, the single
 * commit point of the write path.
 *
 * A reader reads only the manifest, then opens `chunks@main.version` and
 * `chunks_side@side.version`; table versions newer than the manifest (a run in
 * progress, or one that crashed) are never read. The tombstones are the
 * deletion vectors inside `chunks@main.version`, so a restart re-reads the
 * same manifest and a deleted row cannot come back.
 */

import type { VectorIndexHealth } from '../types.js';
import type { BlobStorePort } from '../storage/ports.js';

export const SIDE_MANIFEST_KEY = 'side_manifest.json';
/** Written by putJsonAtomic next to the manifest; a crash can leave it. */
export const SIDE_MANIFEST_TMP_KEY = `${SIDE_MANIFEST_KEY}.tmp`;
/** `{startedAt, heavy}` while a fold-in runs; left behind by a crashed one. */
export const SIDE_FOLD_ATTEMPT_KEY = 'side_fold_attempt.json';
/** `{at, kind, reason}` of the last fold-in or main prune the disk budget skipped; deleted when that step next runs. */
export const SIDE_FOLD_SKIP_KEY = 'side_fold_skip.json';
export const MAIN_TABLE = 'chunks';
export const SIDE_TABLE = 'chunks_side';

/** One table version a manifest pins, with Lance's commit time of it. */
export interface PinnedVersion {
  version: number;
  /** ISO time Lance recorded for the version (listVersions). */
  versionTime: string;
}

/** The versions of a manifest that a later one replaced, kept for cleanup
 *  until `supersededAt` + 1 h + `measuredMs`. */
export interface RecentVersions {
  main: PinnedVersion;
  side: PinnedVersion;
  /** ISO publish time of the manifest that replaced it. */
  supersededAt: string;
  /** Measured duration of the run that published the replacing manifest. */
  measuredMs: number;
}

export interface SideManifest {
  format: 1;
  /** +1 per publish; the readers' fingerprint with the flag on. */
  generation: number;
  publishedAt: string;
  main: PinnedVersion & {
    /** Live rows of the pinned main version. */
    rows: number;
    /** Rows deleted from main since the last fold-in. */
    deletedRows: number;
  };
  side: PinnedVersion & { rows: number };
  /** The versions of the manifest this one replaced (null for the first):
   *  a host may still hold that snapshot, so version cleanup keeps it. */
  prev: { main: PinnedVersion; side: PinnedVersion } | null;
  /** Every manifest replaced within the last 1 h + measured duration (not
   *  only `prev`), so a version quiet for hours is not pruned minutes after it
   *  was replaced. Absent in manifests written before it existed: empty. */
  recent?: RecentVersions[];
  /** Set by a fold-in's publish to its time + 1 h + measured duration, carried
   *  until the pre-fold main version (`mainPruneVersion`) no longer exists:
   *  each publishing run past that time retries the main prune (the unchanged
   *  cutoff reaches the pre-fold version later), then the field is removed.
   *  Absent: nothing owed. */
  mainPruneAfter?: string;
  /** The main version before the fold-in that set `mainPruneAfter`: the debt
   *  is paid when this version is gone. Absent with `mainPruneAfter` (a
   *  manifest of an earlier build): one prune pays the debt. */
  mainPruneVersion?: number;
  /** Lance's commit time of `mainPruneVersion`: until the cleanup cutoff passes it, a prune would delete nothing, so no run is started for it. Absent in earlier manifests. */
  mainPruneVersionTime?: string;
  /** repo → the commit its rows were built from. */
  commits: Record<string, string>;
  foldEpoch: number;
  lastFoldAt: string | null;
  /** The vector_index.json record as of this snapshot. */
  vectorIndex: VectorIndexHealth | null;
  /** repo → ids of chunks the embedding provider refused (not in the tables). */
  blocked: Record<string, string[]>;
  /** Repos whose latest changes failed the pre-publish check: each stays at
   *  its rows and commit of this manifest until a run verifies it (section
   *  13). Absent when none (and in manifests written before it existed). */
  quarantine?: Record<string, QuarantinedRepo>;
  /** Set by a run that recorded a quarantine without publishing: the table
   *  versions it restored to exactly `main.version` / `side.version`. While
   *  they are still the latest, the next run's rollback has nothing to undo.
   *  Version numbers only grow, so any later write makes them stale. */
  restored?: { main: number; side: number };
}

/** One quarantined repo. */
export interface QuarantinedRepo {
  /** ISO time of the first failed run: the repo is stale since then. */
  firstFailedAt: string;
  lastFailedAt: string;
  /** Runs whose check failed for the repo, the first included. */
  failures: number;
  /** The commit its published rows are built from; null if it never published. */
  lastGoodCommit: string | null;
  /** First mismatch of the last failure: row id and column. */
  reason: string;
}

/** CODE_SEARCH_SIDE_INDEX=1 turns the side index on. */
export function sideIndexOn(): boolean {
  return process.env.CODE_SEARCH_SIDE_INDEX === '1';
}

/** The published manifest, or null when there is none. A manifest that
 *  exists but can't be read is an error, never "no manifest": treating it as
 *  absent would bootstrap over a live index. */
export async function readSideManifest(blobs: BlobStorePort): Promise<SideManifest | null> {
  const m = await blobs.getJson<SideManifest>(SIDE_MANIFEST_KEY);
  if (m == null) return null;
  if (m.format !== 1 || typeof m.generation !== 'number' || !m.main || !m.side) {
    throw new Error(`[knowledge-core] ${SIDE_MANIFEST_KEY} has an unknown format (format ${String((m as { format?: unknown }).format)})`);
  }
  return m;
}

/** Publish `m` atomically: fs = temp file + fsync + rename (putJsonAtomic);
 *  other blob stores write one document, which is atomic already. */
export async function writeSideManifest(blobs: BlobStorePort, m: SideManifest): Promise<void> {
  const atomic = (blobs as Partial<AtomicJsonStore>).putJsonAtomic;
  if (typeof atomic === 'function') {
    await atomic.call(blobs, SIDE_MANIFEST_KEY, m, {
      beforeRename: () => {
        sideCrash('after-temp-manifest-write');
        sideCrash('before-rename');
      },
    });
  } else {
    sideCrash('after-temp-manifest-write');
    sideCrash('before-rename');
    await blobs.putJson(SIDE_MANIFEST_KEY, m);
  }
}

/** putJson, atomic where the blob store can (FsBlobStore: temp file + rename), so
 *  a run killed mid-write never leaves a truncated blob (index_stats.json). */
export async function putJsonAtomically(blobs: BlobStorePort, key: string, value: unknown): Promise<void> {
  const atomic = (blobs as Partial<AtomicJsonStore>).putJsonAtomic;
  if (typeof atomic === 'function') await atomic.call(blobs, key, value);
  else await blobs.putJson(key, value);
}

/** A blob store that can replace a JSON blob atomically (FsBlobStore). */
export interface AtomicJsonStore {
  putJsonAtomic(key: string, value: unknown, opts?: { beforeRename?: () => void | Promise<void> }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Test seams: crash injection and mutants. Inert
// unless a test sets a hook or SIDE_TEST_MUTANT.
// ---------------------------------------------------------------------------

/** Where a run can be made to crash (the property test's injected points). */
export type SideCrashPoint =
  | 'after-main-delete'
  | 'after-side-add'
  | 'after-side-optimize'
  | 'inside-verify'
  | 'after-temp-manifest-write'
  | 'before-rename'
  | 'after-rename-before-signal'
  | 'after-fold-add'
  | 'after-optimize'
  | 'after-side-clear';

export const SIDE_CRASH_POINTS: readonly SideCrashPoint[] = [
  'after-main-delete', 'after-side-add', 'after-side-optimize', 'inside-verify', 'after-temp-manifest-write',
  'before-rename', 'after-rename-before-signal', 'after-fold-add', 'after-optimize', 'after-side-clear',
];

let crashHook: ((point: SideCrashPoint) => void) | null = null;

/** Called at every crash point; a hook that throws crashes the run there. */
export function setSideIndexCrashHook(hook: ((point: SideCrashPoint) => void) | null): void {
  crashHook = hook;
}

export function sideCrash(point: SideCrashPoint): void {
  crashHook?.(point);
}

/** SIDE_TEST_MUTANT=<n> turns on deliberate bug n (tests of the tests):
 *  1 skip one main delete batch; 2 skip the side delete; 3 publish before
 *  verify (right after the main deletes); 4 open latest instead of the pinned
 *  version; 5 keep a tombstone after a revert, by (repo, path, contentHash). */
export function sideMutant(): number {
  const n = parseInt(process.env.SIDE_TEST_MUTANT ?? '', 10);
  return Number.isFinite(n) ? n : 0;
}
