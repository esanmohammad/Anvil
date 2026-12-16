/**
 * Side index: undoing unpublished writes, opening pinned snapshots, and the
 * version-cleanup cutoff.
 */

import type { BlobStorePort } from '../storage/ports.js';
import type { VectorStore } from '../vector-store.js';
import { SIDE_MANIFEST_TMP_KEY, sideMutant, writeSideManifest } from './manifest.js';
import type { PinnedVersion, RecentVersions, SideManifest } from './manifest.js';
import { clearFoldSkip, gb, mainDiskBudget, recordFoldSkip } from './disk-budget.js';
import { foldWindows } from './triggers.js';
import { OPTIMIZE_SLOW_MS } from '../vector-index-maintenance.js';
import { windowStartAt } from './window.js';

/** Roll `main` and `side` back to the versions `m` pins when a run (in
 *  progress elsewhere never: one run at a time) left newer ones: checkout +
 *  restore, so the next writes start from exactly what readers see. Deletes a
 *  temp manifest a crash left. */
export async function rollbackToManifest(
  main: VectorStore,
  side: VectorStore,
  m: SideManifest,
  blobs: BlobStorePort,
  log: (msg: string) => void,
): Promise<void> {
  for (const [store, pinned, name] of [[main, m.main, 'chunks'], [side, m.side, 'chunks_side']] as const) {
    const t = store.rawTable();
    if (!t) throw new Error(`[knowledge-core] side index: table ${name} is missing but ${'side_manifest.json'} pins version ${pinned.version}`);
    const latest: number = await t.version();
    if (latest === pinned.version) continue;
    // A restore of the pinned version, recorded with this manifest and not
    // written over since: the table already reads exactly as pinned.
    if (m.restored && latest === (name === 'chunks' ? m.restored.main : m.restored.side)) continue;
    const held: Array<{ version: number }> = await t.listVersions();
    if (!held.some((v) => v.version === pinned.version)) {
      throw new Error(`[knowledge-core] side index: version ${pinned.version} of table ${name}, pinned by ${'side_manifest.json'} (generation ${m.generation}), no longer exists (the table holds versions ${held.map((v) => v.version).join(', ')}): cleanup removed it. Refusing to run; the published snapshot cannot be restored.`);
    }
    await t.checkout(pinned.version);
    await t.restore();
    log(`side index: rolled back ${name} from ${latest} to ${pinned.version}`);
  }
  if (await blobs.exists(SIDE_MANIFEST_TMP_KEY)) await blobs.delete(SIDE_MANIFEST_TMP_KEY);
}

/** Roll `store`'s table back to `version` (checkout + restore) when it is newer. */
export async function restoreTableTo(store: VectorStore, version: number, name: string, log: (msg: string) => void): Promise<void> {
  const t = store.rawTable();
  const latest: number = await t.version();
  if (latest === version) return;
  await t.checkout(version);
  await t.restore();
  log(`side index: rolled back ${name} from ${latest} to ${version}`);
}

/** A handle on `store`'s table at exactly `version` (a fixed snapshot). */
export async function openPinned(store: VectorStore, version: number): Promise<any> {
  if (sideMutant() === 4) return store.rawTable(); // mutant: latest, not the pinned version
  return store.openTableAt(version);
}

/** The two tables of a published manifest, as a reader opens them. */
export async function openSnapshotTables(main: VectorStore, side: VectorStore, m: SideManifest): Promise<{ main: any; side: any }> {
  const [mt, st] = await Promise.all([openPinned(main, m.main.version), openPinned(side, m.side.version)]);
  return { main: mt, side: st };
}

/** The version a table handle is at, with Lance's commit time of it. */
export async function pinnedVersionOf(table: any): Promise<PinnedVersion> {
  const version: number = await table.version();
  const versions: Array<{ version: number; timestamp: Date }> = await table.listVersions();
  const v = versions.find((x) => x.version === version);
  if (!v) throw new Error(`[knowledge-core] side index: version ${version} not listed by the table`);
  return { version, versionTime: new Date(v.timestamp).toISOString() };
}

/** A cutoff older than every version: `optimize` prunes nothing. LanceDB
 *  0.27.2 turns the cutoff into an age when optimize() is called and prunes
 *  after compaction and index updates, so the effective cutoff moves later by
 *  however long those take; every optimize that runs before a publish gets this,
 *  so it can never delete a version the published manifest pins. */
export const NO_PRUNE = new Date(0);

/** Versions of the previous manifest are kept this long, plus the measured duration of the run's writes. */
const CLEANUP_MARGIN_MS = 3_600_000;

let warnedUnparseable = false;

/** The entries of `recent` still inside their 1 h + measured keep window at `now`. */
export function liveRecent(recent: RecentVersions[] | undefined, now: Date): RecentVersions[] {
  return (recent ?? []).filter((r) => {
    const end = Date.parse(r.supersededAt) + CLEANUP_MARGIN_MS + (Number(r.measuredMs) || 0);
    if (Number.isNaN(end) && !warnedUnparseable) {
      warnedUnparseable = true;
      console.error(`[knowledge-core] side index: a recent version entry has an unparseable supersededAt (${String(r.supersededAt).slice(0, 40)}); it is kept`);
    }
    return Number.isNaN(end) || now.getTime() <= end; // an unparseable supersededAt stays protected
  });
}

/** The `recent` list of the manifest that replaces `g` at `publishedAt`: the
 *  entries of `g` still inside their window, plus `g`'s own versions. */
export function nextRecent(g: SideManifest, publishedAt: Date, measuredMs: number): RecentVersions[] {
  const pin = (v: PinnedVersion): PinnedVersion => ({ version: v.version, versionTime: v.versionTime });
  return [
    ...liveRecent(g.recent, publishedAt),
    { main: pin(g.main), side: pin(g.side), supersededAt: publishedAt.toISOString(), measuredMs },
  ];
}

/** When main's pre-fold versions stop being protected: the fold-in's publish + 1 h + its measured duration. */
export function mainPruneAfter(publishedAt: Date, measuredMs: number): string {
  return new Date(publishedAt.getTime() + CLEANUP_MARGIN_MS + (Number(measuredMs) || 0)).toISOString();
}

/** A run past `m.mainPruneAfter` owes main a prune (an unparseable value counts as due: the cutoff still protects every pinned version). */
export function mainPruneDue(m: SideManifest, now: Date): boolean {
  return m.mainPruneAfter !== undefined && !(now.getTime() <= Date.parse(m.mainPruneAfter));
}

/** The cutoff of the prune that follows a publish. `m` is the manifest just
 *  published; a host holds its snapshot and the one before it (`m.prev`), and a
 *  version stays until 1 h + measured after the manifest that replaced it
 *  (`m.recent`), so the cutoff is the oldest version time of all of them, or
 *  now − CODE_SEARCH_LANCE_RETENTION_HOURS if that is older, less 1 h and
 *  `measuredMs` (the duration of the optimize that produced `m`). Taken before
 *  the prune starts. */
export function cleanupCutoff(m: SideManifest, now: Date, measuredMs = 0): Date {
  const hours = Number(process.env.CODE_SEARCH_LANCE_RETENTION_HOURS) || 1;
  const times = pinnedVersionTimes(m, now).map((t) => Date.parse(t));
  return new Date(Math.min(now.getTime() - hours * 3_600_000, ...times) - CLEANUP_MARGIN_MS - measuredMs);
}

/** The version times of every table version `m` protects: its own, its
 *  previous manifest's and those of `recent` still inside their window. */
function pinnedVersionTimes(m: SideManifest, now: Date): string[] {
  return [
    m.main.versionTime, m.side.versionTime, m.prev?.main.versionTime, m.prev?.side.versionTime,
    ...liveRecent(m.recent, now).flatMap((r) => [r.main.versionTime, r.side.versionTime]),
  ].filter((t): t is string => !!t);
}

/** The cutoff of the prune inside a fold-in's own optimize, where `m`
 *  is the manifest the fold-in starts from and `measuredMs` the writes' duration
 *  so far. Every version the fold-in writes is newer than the cutoff, and `m`'s
 *  pinned versions are all older than it is late: if the cutoff is not strictly
 *  older than every one of them (or is not a valid time), nothing is pruned. */
export function foldPruneCutoff(m: SideManifest, now: Date, measuredMs: number, log: (msg: string) => void): Date {
  const cutoff = cleanupCutoff(m, now, measuredMs);
  const pinned = pinnedVersionTimes(m, now).map((t) => Date.parse(t));
  if (!Number.isFinite(cutoff.getTime()) || pinned.some((t) => !(cutoff.getTime() < t))) {
    log(`side index: the fold-in's prune is skipped: its cutoff (${Number.isFinite(cutoff.getTime()) ? cutoff.toISOString() : 'invalid'}) is not older than every version the published manifest pins`);
    return NO_PRUNE;
  }
  return cutoff;
}

/** Prune old versions of `stores` after `m` is published. Quick on the
 *  side; on main it is a full optimize, run once its protection is over by the
 *  first run in the fold window past `m.mainPruneAfter` (a fold-in prunes main
 *  inside its own optimize). Never fails the run: the manifest is
 *  already published. True when every store was pruned. */
export async function pruneVersions(stores: VectorStore[], m: SideManifest, measuredMs: number, log: (msg: string) => void): Promise<boolean> {
  const cutoff = cleanupCutoff(m, new Date(), measuredMs);
  // A NaN cutoff (an unparseable versionTime) makes LanceDB prune all but the latest version.
  if (!Number.isFinite(cutoff.getTime())) {
    log('side index: version cleanup skipped: cutoff is not a valid time (unparseable versionTime in the manifest)');
    return false;
  }
  let ok = true;
  for (const store of stores) {
    try {
      const started = Date.now();
      await store.rawTable().optimize({ cleanupOlderThan: cutoff });
      const tookMs = Date.now() - started;
      if (tookMs > OPTIMIZE_SLOW_MS) {
        log(`WARN optimize with a prune cutoff took ${Math.round(tookMs / 60_000)} min (over ${OPTIMIZE_SLOW_MS / 60_000} min): the cutoff moved later by that much; the margin is 1 h`);
      }
    } catch (err) {
      ok = false;
      log(`side index: version cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return ok;
}

/** Could a prune of main delete anything yet? False while the cleanup cutoff has
 *  not passed the pre-fold version (`mainPruneVersionTime`); true when that time
 *  is unknown (a manifest of an earlier build). */
export function mainPruneReachable(m: SideManifest, now: Date): boolean {
  const t = m.mainPruneVersionTime === undefined ? NaN : Date.parse(m.mainPruneVersionTime);
  return Number.isNaN(t) || cleanupCutoff(m, now, 0).getTime() > t;
}

const loggedOnce = new Set<string>();
function logOnce(key: string, msg: string, log: (msg: string) => void): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(msg);
}

/** Pay main's prune debt (see `mainPruneAfter`): past that time, inside the fold
 *  window and when the disk budget holds (one index copy), each run prunes
 *  main with the unchanged cutoff once it reaches the pre-fold version
 *  (`mainPruneVersion`; before that the optimize would delete nothing, so it is
 *  skipped), and the debt is cleared only when that version no longer exists: the
 *  same manifest, same generation, without the fields. Returns the manifest in
 *  force (`m`, or without the debt once paid). */
export async function pruneMainWhenDue(main: VectorStore, m: SideManifest, measuredMs: number, blobs: BlobStorePort, log: (msg: string) => void): Promise<SideManifest> {
  if (!mainPruneDue(m, new Date())) return m;
  const owed = m.mainPruneVersion;
  const owedVersion = async (): Promise<{ version: number; timestamp: Date } | undefined> =>
    (await main.rawTable().listVersions()).find((x: { version: number }) => x.version === owed);
  const v = owed === undefined ? undefined : await owedVersion();
  if (owed === undefined || v) {
    // The cutoff deletes versions older than itself: at or before the version's time there is nothing to delete yet.
    if (v && !(cleanupCutoff(m, new Date(), measuredMs).getTime() > new Date(v.timestamp).getTime())) return m;
    // The prune is a full optimize of main: only in the fold window (no window set: any time), and when the disk holds it.
    const now = new Date();
    const { window } = foldWindows();
    if (window && windowStartAt(window, now) === null) {
      logOnce(`${m.mainPruneAfter}|window`, 'side index: main prune is due; it waits for the fold window', log);
      return m;
    }
    const budget = await mainDiskBudget(main, 'main-prune', m.main.deletedRows > 0);
    if (budget && !budget.ok) {
      const reason = `disk budget (need ${gb(budget.needBytes)} GB, free ${gb(budget.freeBytes)} GB)`;
      if (await recordFoldSkip(blobs, 'main-prune', reason, now)) log(`WARN side index: main prune skipped: ${reason}`);
      return m;
    }
    log('side index: the main versions the last fold-in replaced are past their window; pruning main');
    // A failure records a skip, so the scheduler does not retry a full optimize of main every interval (for an hour).
    const failed = async (why: string): Promise<SideManifest> => {
      if (await recordFoldSkip(blobs, 'main-prune', why, now)) log(`WARN side index: main prune skipped: ${why}`);
      return m;
    };
    if (!(await pruneVersions([main], m, measuredMs, log))) return failed('prune failed');
    if (owed !== undefined && (await owedVersion())) return failed('the pre-fold main version is still there after the prune');
    await clearFoldSkip(blobs, 'main-prune');
  }
  const { mainPruneAfter: _owedAfter, mainPruneVersion: _owedVersion, mainPruneVersionTime: _owedTime, ...rest } = m;
  await writeSideManifest(blobs, rest);
  return rest as SideManifest;
}
