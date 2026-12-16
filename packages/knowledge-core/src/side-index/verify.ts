/**
 * Side index: reading rows back and checking them before a publish.
 */

import type { BlobStorePort } from '../storage/ports.js';
import { CHUNK_COLUMNS, contentHash } from '../vector-store.js';
import { iterateRepoChunks } from '../repo-chunks.js';
import { rowDigest, MultisetFingerprint, addTo, differingColumn, idHashKey } from './digest.js';
import { sideCrash } from './manifest.js';

const esc = (s: string): string => s.replace(/'/g, "''");

/** Every row a query returns, a batch at a time (bounded memory). */
export async function forEachRow(query: any, fn: (row: Record<string, any>) => void): Promise<void> {
  for await (const batch of query) {
    for (const row of batch.toArray()) fn(row);
  }
}

/** A stored row as the side index's diff and checks see it. */
export interface RowKey {
  id: string;
  digest: string;
  contentHash: string;
  filePath: string;
}

/** The rows of one repo in a pinned table. */
export async function repoRows(table: any, repo: string): Promise<RowKey[]> {
  const out: RowKey[] = [];
  await forEachRow(
    table.query().where(`repoName = '${esc(repo)}'`).select([...CHUNK_COLUMNS, 'contentHash']),
    (r) => out.push({ id: r.id, digest: rowDigest(r), contentHash: r.contentHash, filePath: r.filePath }),
  );
  return out;
}

/** Multiset of `id\0digest` keys. */
export function countKeys(keys: Iterable<string>): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
}

/** One difference the read-back check found, owned by `repo` (row `id`). */
export interface RepoDiff { repo: string; id: string; text: string }

/** Check each scope repo's rows in the new main and side versions: the
 *  (id, digest) multiset equals `expected`, and no id is live in both
 *  tables. Returns the differences (empty when everything matches). */
export async function verifyScopeRepos(
  mainNew: any,
  sideNew: any,
  expected: Map<string, Map<string, number>>,
): Promise<RepoDiff[]> {
  sideCrash('inside-verify');
  const diffs: RepoDiff[] = [];
  const keyDiff = (repo: string, k: string, text: string): RepoDiff => ({ repo, id: k.split('\u0000')[0], text: `${repo}: row ${k.replace('\u0000', ' digest ')} ${text}` });
  for (const [repo, want] of expected) {
    const [m, s] = await Promise.all([repoRows(mainNew, repo), repoRows(sideNew, repo)]);
    const mainIds = new Set(m.map((r) => r.id));
    for (const r of s) if (mainIds.has(r.id)) diffs.push({ repo, id: r.id, text: `${repo}: id ${r.id} live in both tables` });
    const have = countKeys([...m, ...s].map((r) => `${r.id}\u0000${r.digest}`));
    for (const [k, n] of want) {
      const got = have.get(k) ?? 0;
      if (got !== n) diffs.push(keyDiff(repo, k, `expected ×${n}, found ×${got}`));
    }
    for (const [k, n] of have) {
      if (!want.has(k)) diffs.push(keyDiff(repo, k, `found ×${n}, not expected`));
    }
  }
  return diffs;
}

/** Short reason for a repo's first difference: the row id and the first
 *  column where the stored row differs from its chunk. */
export async function mismatchReason(blobs: BlobStorePort, d: RepoDiff, mainNew: any, sideNew: any): Promise<string> {
  if (/live in both tables$/.test(d.text)) return `id ${d.id}: live in both tables`;
  const stored: Array<Record<string, any>> = [];
  for (const t of [mainNew, sideNew]) {
    await forEachRow(t.query().where(`id = '${esc(d.id)}'`).select(CHUNK_COLUMNS), (r) => stored.push(r));
  }
  let col: string | null = null;
  let found = false;
  for await (const c of iterateRepoChunks(blobs, [d.repo])) {
    if (c.id !== d.id) continue;
    found = true;
    col = stored.length > 0 ? differingColumn(stored[0], c) : null;
    break;
  }
  const what = !found ? 'not in the chunk file' : stored.length === 0 ? 'missing from the tables' : col ? `column ${col} differs` : `stored ×${stored.length}`;
  return `id ${d.id}: ${what}`.slice(0, 300);
}

/** Index problems of a new snapshot that a row read-back cannot see. The side
 *  must hold every non-vector index of main, and no index of the side (or of
 *  main, after a fold-in) may leave rows unindexed: PhraseQuery reads only
 *  indexed rows, and `optimizeIndexes` swallows its errors. */
export async function indexCoverageProblems(mainNew: any, sideNew: any, checkMain: boolean): Promise<string[]> {
  type Idx = { name: string; columns: string[] };
  const [mainIdx, sideIdx] = await Promise.all([mainNew.listIndices(), sideNew.listIndices()]) as [Idx[], Idx[]];
  const problems: string[] = [];
  for (const i of mainIdx) {
    if (!i.columns.includes('vector') && !sideIdx.some((j) => j.name === i.name)) problems.push(`chunks_side lacks index ${i.name}`);
  }
  const unindexed = async (table: any, label: string, indexes: Idx[]): Promise<void> => {
    for (const i of indexes) {
      const n: number = (await table.indexStats(i.name))?.numUnindexedRows ?? 0;
      if (n > 0) problems.push(`${label} index ${i.name} leaves ${n} rows unindexed`);
    }
  };
  await unindexed(sideNew, 'chunks_side', sideIdx);
  if (checkMain) await unindexed(mainNew, 'chunks', mainIdx);
  return problems;
}

/** repo → fingerprint of the (id, contentHash) of every live row of a table. */
export async function tableFingerprints(table: any, into = new Map<string, MultisetFingerprint>()): Promise<Map<string, MultisetFingerprint>> {
  await forEachRow(table.query().select(['id', 'contentHash', 'repoName']), (r) => {
    addTo(into, r.repoName ?? '', idHashKey(r.id, r.contentHash));
  });
  return into;
}

/** repo → fingerprint of the (id, contentHash) of every chunk of its chunk file. */
export async function chunkFileFingerprints(
  blobs: BlobStorePort,
  repos: string[],
): Promise<Map<string, MultisetFingerprint>> {
  const out = new Map<string, MultisetFingerprint>();
  for (const repo of repos) {
    for await (const c of iterateRepoChunks(blobs, [repo])) addTo(out, repo, idHashKey(c.id, contentHash(c.contextualizedContent)));
  }
  return out;
}

/** Repos whose fingerprints differ between `a` and `b`, other than `skip`. */
export function differingRepos(
  a: Map<string, MultisetFingerprint>,
  b: Map<string, MultisetFingerprint>,
  skip: Set<string> = new Set(),
): string[] {
  const out: string[] = [];
  for (const repo of new Set([...a.keys(), ...b.keys()])) {
    if (skip.has(repo)) continue;
    const fa = a.get(repo);
    const fb = b.get(repo);
    if (!(fa ? fa.equals(fb) : !fb || fb.count === 0)) out.push(repo);
  }
  return out;
}
