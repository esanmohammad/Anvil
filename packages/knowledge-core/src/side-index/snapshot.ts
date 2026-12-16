/**
 * Side index read path: one snapshot per request.
 *
 * A snapshot is the two tables a published manifest pins, opened at exactly
 * those versions, and the merging executor over them. Readers never open a
 * table's latest version while a manifest exists.
 *
 * - Host mode (CODE_SEARCH_SEARCH_HOST_SOCKET): the host holds the
 *   snapshots; a worker's retriever is bound to the host's current
 *   generation when it is built, and every request it sends names it.
 * - Local mode: the retriever opens the manifest's snapshot itself.
 *
 * With no manifest yet (flag just turned on, bootstrap not published) readers
 * read the latest `chunks` as with the flag off.
 */

import type { KnowledgeConfig } from '../config.js';
import type { BlobStorePort } from '../storage/ports.js';
import { resolveVectorTarget } from '../storage/resolve.js';
import { searchHostClient, RemoteExecutor } from '../search-host/client.js';
import type { SnapshotInfo } from '../search-host/protocol.js';
import { LocalExecutor } from '../table-executor.js';
import { VectorStore, sharedSession } from '../vector-store.js';
import { MAIN_TABLE, SIDE_TABLE, readSideManifest, sideMutant, type SideManifest } from './manifest.js';
import { MergingExecutor } from './merging-executor.js';

/** Two pinned tables and the executor that reads them as one. */
export interface Snapshot {
  generation: number;
  manifest: SideManifest;
  main: any; // lancedb.Table at manifest.main.version
  side: any; // lancedb.Table at manifest.side.version
  executor: MergingExecutor;
  close(): void;
}

/** Opens `m`'s snapshot on connection `db`: both tables checked out at the
 *  pinned versions. The side's vector queries use main's index distance type
 *  (default l2). Index sets that differ (other than main's vector index) are
 *  logged. */
export async function openSnapshot(db: any, m: SideManifest, log: (msg: string) => void = () => {}): Promise<Snapshot> {
  const [main, side] = await Promise.all([openPinned(db, MAIN_TABLE, m.main.version), openPinned(db, SIDE_TABLE, m.side.version)]);
  const [mainIdx, sideIdx] = await Promise.all([main.listIndices(), side.listIndices()]) as Array<Array<{ name: string; indexType: string; columns: string[] }>>;
  const vectorIdx = mainIdx.find((i) => i.columns.includes('vector'));
  const distanceType: string = (vectorIdx && (await main.indexStats(vectorIdx.name))?.distanceType) || 'l2';
  const missing = mainIdx.filter((i) => i !== vectorIdx && !sideIdx.some((j) => j.name === i.name)).map((i) => i.name);
  if (missing.length > 0) log(`side index: generation ${m.generation}: chunks_side lacks main's indexes ${missing.join(', ')}`);
  const executor = new MergingExecutor(new LocalExecutor(main), new LocalExecutor(side, { distanceType }), {
    generation: m.generation,
    refineMain: !!vectorIdx && /PQ/i.test(vectorIdx.indexType),
    mainDeletedRows: m.main.deletedRows,
  });
  return {
    generation: m.generation,
    manifest: m,
    main,
    side,
    executor,
    close: () => { main.close(); side.close(); },
  };
}

/** `name` at `version`. SIDE_TEST_MUTANT=4 (a test of the tests) opens the
 *  latest version instead. */
async function openPinned(db: any, name: string, version: number): Promise<any> {
  const t = await db.openTable(name);
  if (sideMutant() !== 4) await t.checkout(version);
  return t;
}

/** The readers' fingerprint for manifest generation `g`. */
export function snapshotFingerprint(g: number): string {
  return `side:${g}`;
}

/** The snapshot a reader of `project` binds to now: the search host's current
 *  one in host mode, else the published manifest's. Null when there is none
 *  (no manifest yet): read as with the flag off. */
export async function currentSnapshot(project: string, blobs: BlobStorePort): Promise<SnapshotInfo | null> {
  const socket = process.env.CODE_SEARCH_SEARCH_HOST_SOCKET;
  if (socket) {
    const { header } = await searchHostClient(socket).request({ op: 'snapshot', project });
    return header.noTable ? null : (header.result as SnapshotInfo | null) ?? null;
  }
  const m = await readSideManifest(blobs);
  return m ? { generation: m.generation, commits: m.commits, vectorIndex: m.vectorIndex } : null;
}

/** A read-only VectorStore bound to the current snapshot of `project`, and
 *  that snapshot; null when there is none. Host mode: every read names the
 *  generation. Local mode: the manifest's two tables, pinned. */
export async function bindReader(
  project: string, config: KnowledgeConfig | undefined, blobs: BlobStorePort, log?: (msg: string) => void,
): Promise<{ store: VectorStore; snapshot: SnapshotInfo } | null> {
  const target = resolveVectorTarget(project, config);
  const socket = process.env.CODE_SEARCH_SEARCH_HOST_SOCKET;
  if (socket) {
    const info = await currentSnapshot(project, blobs);
    if (!info) return null;
    return { store: VectorStore.withExecutor(new RemoteExecutor(searchHostClient(socket), project, info.generation), target.indexConfig), snapshot: info };
  }
  const m = await readSideManifest(blobs);
  if (!m) return null;
  const lancedb = await import('@lancedb/lancedb');
  const session = target.cacheBudget && lancedb.Session ? sharedSession(lancedb, target.cacheBudget) : undefined;
  const db = await lancedb.connect({
    uri: target.uri,
    ...(target.storageOptions ? { storageOptions: target.storageOptions } : {}),
    ...(session ? { session } : {}),
  });
  const snap = await openSnapshot(db, m, log);
  return {
    store: VectorStore.withExecutor(snap.executor, target.indexConfig),
    snapshot: { generation: m.generation, commits: m.commits, vectorIndex: m.vectorIndex },
  };
}
