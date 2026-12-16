/**
 * Side index: when a run folds the side table into main, and whether it may
 * retrain and recalibrate. Times are UTC.
 */

import type { KnowledgeConfig } from '../config.js';
import { getBlobStore } from '../storage/resolve.js';
import { readSideManifest, sideIndexOn } from './manifest.js';
import type { SideManifest } from './manifest.js';
import { nextWindowStart, parseFoldWindow, windowStartAt } from './window.js';
import { quarantineStatus } from './quarantine.js';
import { readFoldSkip } from './disk-budget.js';
import { mainPruneDue, mainPruneReachable } from './rollback.js';
import type { BlobStorePort } from '../storage/ports.js';
import type { FoldSkip } from './disk-budget.js';
import type { QuarantineStatus } from './quarantine.js';
import type { FoldWindow } from './window.js';

/** Default fold-in window (outside typical working hours). */
export const DEFAULT_FOLD_WINDOW = '21:00-01:00';
/** Default size trigger. */
export const DEFAULT_SIDE_MAX_ROWS = 10_000;
/** A fold-in is due at the next window once main's deleted rows reach this
 *  share of its live rows. */
const DELETED_SHARE = 0.05;

export interface FoldDecision {
  fold: boolean;
  /** Retrain and recalibration allowed (inside the heavy window). */
  heavy: boolean;
  reason: 'window' | 'deletions' | 'size' | null;
}

function envInt(v: string | undefined, dflt: number): number {
  const n = parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** The fold window and the heavy window (default: the fold window) from the settings. */
export function foldWindows(env: NodeJS.ProcessEnv = process.env): {
  window: FoldWindow | null; heavyWindow: FoldWindow | null; windowSpec: string; heavySpec: string;
} {
  const windowSpec = env.CODE_SEARCH_FOLD_WINDOW ?? DEFAULT_FOLD_WINDOW;
  const heavySpec = env.CODE_SEARCH_FOLD_HEAVY_WINDOW ?? windowSpec;
  return { window: parseFoldWindow(windowSpec), heavyWindow: parseFoldWindow(heavySpec), windowSpec, heavySpec };
}

/** What a run that starts at `now` on manifest `m` does. */
export function decideFold(m: SideManifest, now: Date, env: NodeJS.ProcessEnv = process.env): FoldDecision {
  const { window, heavyWindow } = foldWindows(env);
  const heavy = !!heavyWindow && windowStartAt(heavyWindow, now) !== null;
  const start = window ? windowStartAt(window, now) : null;
  const maxRows = envInt(env.CODE_SEARCH_SIDE_MAX_ROWS, DEFAULT_SIDE_MAX_ROWS);
  const sizeTrigger = env.CODE_SEARCH_FOLD_SIZE_TRIGGER !== '0';
  if (start) {
    const foldedThisWindow = !!m.lastFoldAt && Date.parse(m.lastFoldAt) >= start.getTime();
    const deletionsDue = m.main.deletedRows > 0 && m.main.deletedRows >= DELETED_SHARE * m.main.rows;
    if (!foldedThisWindow && m.side.rows > 0) return { fold: true, heavy, reason: 'window' };
    if (!foldedThisWindow && deletionsDue) return { fold: true, heavy, reason: 'deletions' };
  }
  if (m.side.rows >= maxRows && (sizeTrigger || start)) return { fold: true, heavy, reason: 'size' };
  return { fold: false, heavy, reason: null };
}

/** The scheduler's predicate: should a run start now even with no change?
 *  True when a fold-in is due, or the side index is on and has no manifest
 *  yet (the first run bootstraps it). Always false with the flag off. */
export async function sideIndexFoldDue(project: string, config?: KnowledgeConfig, now: Date = new Date()): Promise<boolean> {
  if (!sideIndexOn()) return false;
  const blobs = getBlobStore(project, config);
  const m = await readSideManifest(blobs);
  return !m || decideFold(m, now).fold || (await pruneDebtDue(m, blobs, now));
}

/** Main's prune debt is payable now: due, inside the fold window (no window: any time), and not
 *  skipped for disk within the last hour (a run could not pay it either). */
async function pruneDebtDue(m: SideManifest, blobs: BlobStorePort, now: Date, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!mainPruneDue(m, now) || !mainPruneReachable(m, now)) return false;
  const { window } = foldWindows(env);
  if (window && windowStartAt(window, now) === null) return false;
  const skip = await readFoldSkip(blobs);
  return !(skip?.kind === 'main-prune' && now.getTime() - Date.parse(skip.at) < 3_600_000);
}

/** The `sideIndex` block of /admin/api/status. */
export interface SideIndexStatus {
  enabled: true;
  /** false until the first run publishes a manifest. */
  manifest: boolean;
  generation?: number;
  foldEpoch?: number;
  publishedAt?: string;
  sideRows?: number;
  sideMaxRows: number;
  mainRows?: number;
  mainDeletedRows?: number;
  lastFoldAt?: string | null;
  foldWindow: string;
  heavyWindow: string;
  inFoldWindow: boolean;
  inHeavyWindow: boolean;
  /** Start of the next fold window (ISO), null with no window. */
  nextFoldWindow: string | null;
  /** Why a fold-in would start now, null when none is due. */
  foldDue?: FoldDecision['reason'];
  /** A retrain / nprobes calibration is due and waits for the heavy window. */
  retrainDue?: boolean;
  retrainDeferredSince?: string | null;
  calibrationDue?: boolean;
  calibrationDeferredSince?: string | null;
  /** The last fold-in or main prune the disk budget skipped; absent once that step ran. */
  lastSkip?: FoldSkip;
  /** Repos held at their last published state: alert on > 0. */
  quarantinedRepos: number;
  quarantine: QuarantineStatus[];
}

/** Status block for the side index; null with the flag off (nothing is read). */
export async function sideIndexStatus(
  project: string, config?: KnowledgeConfig, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env,
): Promise<SideIndexStatus | { enabled: true; error: string } | null> {
  if (!sideIndexOn()) return null;
  try {
    const { window, heavyWindow, windowSpec, heavySpec } = foldWindows(env);
    const out: SideIndexStatus = {
      enabled: true,
      manifest: false,
      sideMaxRows: envInt(env.CODE_SEARCH_SIDE_MAX_ROWS, DEFAULT_SIDE_MAX_ROWS),
      foldWindow: windowSpec,
      heavyWindow: heavySpec,
      inFoldWindow: !!window && windowStartAt(window, now) !== null,
      inHeavyWindow: !!heavyWindow && windowStartAt(heavyWindow, now) !== null,
      nextFoldWindow: window ? nextWindowStart(window, now).toISOString() : null,
      quarantinedRepos: 0,
      quarantine: [],
    };
    const blobs = getBlobStore(project, config);
    const m = await readSideManifest(blobs);
    if (!m) return out;
    const v = m.vectorIndex;
    const lastSkip = await readFoldSkip(blobs);
    return {
      ...out,
      ...(lastSkip ? { lastSkip } : {}),
      manifest: true,
      generation: m.generation,
      foldEpoch: m.foldEpoch,
      publishedAt: m.publishedAt,
      sideRows: m.side.rows,
      mainRows: m.main.rows,
      mainDeletedRows: m.main.deletedRows,
      lastFoldAt: m.lastFoldAt,
      foldDue: decideFold(m, now, env).reason,
      retrainDue: !!v?.retrainDeferredSince,
      retrainDeferredSince: v?.retrainDeferredSince ?? null,
      calibrationDue: !!v?.calibrationDeferredSince,
      calibrationDeferredSince: v?.calibrationDeferredSince ?? null,
      quarantinedRepos: Object.keys(m.quarantine ?? {}).length,
      quarantine: quarantineStatus(m, now),
    };
  } catch (err) {
    return { enabled: true, error: err instanceof Error ? err.message : String(err) };
  }
}
