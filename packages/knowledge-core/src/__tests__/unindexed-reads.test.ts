/**
 * What each read path returns between a write and the next optimize(): rows
 * no index covers yet, and rows deleted since. Every path except phraseSearch
 * scans the unindexed rows, and no path returns a deleted row. phraseSearch
 * (LanceDB 0.27.2 PhraseQuery) sees only indexed rows — so a writer run that
 * appended rows must optimize before readers reopen, or exact-phrase search
 * misses them (maintainVectorIndex does).
 *
 * A table with an IVF_FLAT, three FTS and seven scalar indexes, then appends,
 * rewrites and deletes with no optimize. Real LanceDB; skips when the native
 * binding can't load.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { VectorStore, contentHash } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk } from '@esankhan3/anvil-knowledge-core';

const DIM = 16;
const BASE = 2000;

let seed = 0x0dd5eed >>> 0;
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const centers = Array.from({ length: 40 }, () => Array.from({ length: DIM }, () => rand() * 10));
const near = (c: number[]): number[] => c.map((v) => v + rand() - 0.5);
/** A vector away from the data: only its own row is close. */
const far = (k: number): number[] => Array.from({ length: DIM }, (_, d) => (d === k % DIM ? 500 + k : -50));

type Row = CodeChunk & { embedding: number[] };
function row(id: string, repo: string, file: string, entity: string, text: string, embedding: number[], parent?: string): Row {
  return {
    id, filePath: file, repoName: repo, project: 'p', startLine: 1, endLine: 2,
    content: text, contextPrefix: '', contextualizedContent: text, language: 'ts',
    entityType: 'function', entityName: entity, parentEntity: parent, tokens: 5,
    imports: [], exports: [], embedding,
  };
}

const baseRows = Array.from({ length: BASE }, (_, i) =>
  row(`b${i}`, 'base', `base/f${i % 50}.ts`, `baseEntity${i}`, `function baseEntity${i} alpha${i} plain words`, near(centers[i % centers.length])));

/** Appended after every index was built: no index covers them. */
const fresh = [
  row('n0', 'fresh', 'fresh/quokka.ts', 'renderQuokkaTemplate',
    'renderQuokkaTemplate xylophonequark frobZorblax failed to render quokka template', far(0), 'QuokkaView'),
  row('n1', 'fresh', 'fresh/wombat.ts', 'deleteMeWombat', 'deleteMeWombat wombatonly gone without trace', far(1)),
  row('n2', 'fresh', 'fresh/other.ts', 'otherFreshThing', 'otherFreshThing numbatonly stays here', far(2)),
];

/** A word only in the row's text, a phrase of it, a part of its entity name,
 *  and (optional) words only its compound identifier holds — for the
 *  split-column query of fullTextSearch. */
interface Probe { word: string; phrase: string; substring: string; split?: string }
const n0Probe: Probe = { word: 'xylophonequark', phrase: 'failed to render quokka template', substring: 'QuokkaTempl', split: 'zorblax' };
const n1Probe: Probe = { word: 'wombatonly', phrase: 'gone without trace', substring: 'MeWomb' };
const n2Probe: Probe = { word: 'numbatonly', phrase: 'numbatonly stays here', substring: 'FreshThin' };
const b7Probe: Probe = { word: 'alpha7', phrase: 'alpha7 plain words', substring: 'seEntity7' };

const ids = (xs: Array<{ chunk: { id: string } }>) => xs.map((s) => s.chunk.id);

/** Whether each read path returns the row. */
async function reads(v: VectorStore, r: Row, p: Probe): Promise<Record<string, boolean>> {
  const has = (xs: string[]) => xs.includes(r.id);
  const out: Record<string, boolean> = {
    // nprobes 1: the row's own partition at most — unindexed rows are scanned whatever the probes.
    vectorSearch: has(ids(await v.vectorSearch(r.embedding, { limit: 10, nprobes: 1 }))),
    vectorSearchFiltered: has(ids(await v.vectorSearch(r.embedding, { limit: 10, nprobes: 1, filter: `repoName = '${r.repoName}'` }))),
    fullTextSearch: has(ids(await v.fullTextSearch(p.word, 10))),
    fullTextSearchFiltered: has(ids(await v.fullTextSearch(p.word, 10, `repoName = '${r.repoName}'`))),
    searchByEntityName: has(ids(await v.searchByEntityName([r.entityName!], 10))),
    searchByEntitySubstring: has(ids(await v.searchByEntitySubstring(p.substring, 10))),
    phraseSearch: has(ids(await v.phraseSearch(p.phrase, 10))),
    getByIds: (await v.getByIds([r.id])).some((c) => c.id === r.id),
    getChunksByEntity: has(ids(await v.getChunksByEntity([{ repoName: r.repoName, filePath: r.filePath, entityName: r.entityName }]))),
    getChunksByFile: (await v.getChunksByFile(r.repoName, r.filePath)).some((c) => c.id === r.id),
  };
  if (p.split) out.fullTextSearchSplitColumn = has(ids(await v.fullTextSearch(p.split, 10)));
  return out;
}
const every = (o: Record<string, boolean>, found: boolean, except: Record<string, boolean> = {}) =>
  Object.fromEntries(Object.keys(o).map((k) => [k, k in except ? except[k] : found]));

async function withTable(t: { skip: (msg: string) => void }, fn: (v: VectorStore, dir: string) => Promise<void>): Promise<void> {
  try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb native binding unavailable'); return; }
  const base = join(tmpdir(), `kc-unidx-${randomBytes(6).toString('hex')}`);
  mkdirSync(base, { recursive: true });
  try {
    const dir = join(base, 'lancedb');
    const v = new VectorStore(dir);
    await v.init({ healCorrupt: true });
    await v.addChunks(baseRows, { skipIndex: true });
    // Scalar indexes first, as on a table that had them before the entity-name
    // trigram index: entityName then has its BTREE too.
    await v.ensureScalarIndexes();
    await v.ensureFtsIndex();
    assert.equal((await v.ensureVectorIndex({ minRows: 100 })).status, 'built');
    assert.equal(await v.hasUnindexedRows(), false, 'precondition: every index covers the table');
    await fn(v, dir);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function chunksTable(dir: string) {
  const lancedb = await import('@lancedb/lancedb');
  return (await lancedb.connect(dir)).openTable('chunks');
}

/** Every index of the table, with its unindexed row count. */
async function unindexedByIndex(dir: string): Promise<Record<string, number>> {
  const tbl = await chunksTable(dir);
  const out: Record<string, number> = {};
  for (const { name } of await tbl.listIndices()) out[name] = (await tbl.indexStats(name))?.numUnindexedRows ?? -1;
  return out;
}

describe('reads between a write and the next optimize', () => {
  it('appended rows: every read path but phraseSearch finds them; phraseSearch only after optimize', async (t) => {
    await withTable(t, async (v, dir) => {
      await v.addChunks(fresh, { skipIndex: true });
      await v.ensureFtsIndex();
      const unindexed = await unindexedByIndex(dir);
      assert.equal(Object.keys(unindexed).length, 11, `vector + 3 FTS + 7 scalar indexes: ${JSON.stringify(unindexed)}`);
      for (const [name, n] of Object.entries(unindexed)) assert.equal(n, fresh.length, `${name} covers none of the appended rows`);

      const got = await reads(v, fresh[0], n0Probe);
      assert.deepEqual(got, every(got, true, { phraseSearch: false }));
      // Only the split-column query matches 'zorblax': the original column holds
      // the whole identifier (frobzorblax).
      const original = await (await chunksTable(dir)).search('zorblax', 'fts', 'contextualizedContent').select(['id']).toArray();
      assert.deepEqual(original.map((r) => r.id), []);
      assert.deepEqual(ids(await v.fullTextSearch('zorblax', 10)), ['n0']);
      // Ranked with the indexed rows, not after them.
      assert.equal(ids(await v.vectorSearch(fresh[0].embedding, { limit: 1, nprobes: 1 }))[0], 'n0');
      assert.deepEqual(ids(await v.vectorSearch(fresh[0].embedding, { limit: 5, filter: "repoName = 'fresh'" })).sort(), ['n0', 'n1', 'n2']);

      // PhraseQuery searches indexed rows only (LanceDB 0.27.2), with no error.
      assert.deepEqual(ids(await v.phraseSearch('render quokka template', 10)), []);
      await v.optimizeIndexes();
      assert.deepEqual(ids(await v.phraseSearch('render quokka template', 10)), ['n0']);
      assert.deepEqual(await reads(v, fresh[0], n0Probe), every(got, true));
    });
  });

  it('rows deleted without optimize — indexed or not — are returned by no read path', async (t) => {
    await withTable(t, async (v) => {
      await v.addChunks(fresh, { skipIndex: true });
      const b7 = baseRows[7];
      // Positive controls: both rows are found before the delete.
      const beforeB7 = await reads(v, b7, b7Probe);
      assert.deepEqual(beforeB7, every(beforeB7, true));
      const beforeN1 = await reads(v, fresh[1], n1Probe);
      assert.deepEqual(beforeN1, every(beforeN1, true, { phraseSearch: false }));

      await v.deleteChunksByIds(['b7', 'n1']);
      assert.ok(await v.hasUnindexedRows(), 'still not optimized');

      const afterB7 = await reads(v, b7, b7Probe);
      assert.deepEqual(afterB7, every(afterB7, false), 'an indexed row deleted: gone from every path');
      const afterN1 = await reads(v, fresh[1], n1Probe);
      assert.deepEqual(afterN1, every(afterN1, false), 'an unindexed row deleted: gone from every path');
      // The top-k still fills: deletions are filtered before the limit.
      assert.equal((await v.vectorSearch(b7.embedding, { limit: 10, nprobes: 1 })).length, 10);
      assert.equal((await v.fullTextSearch('plain words', 10)).length, 10);
      // Neighbours are unaffected.
      const n2 = await reads(v, fresh[2], n2Probe);
      assert.deepEqual(n2, every(n2, true, { phraseSearch: false }));
      assert.equal((await v.getStats())?.rowCount, BASE + fresh.length - 2);
    });
  });

  it('a row rewritten under the same id (delete + append) returns only its new version', async (t) => {
    await withTable(t, async (v) => {
      const old = baseRows[11];
      const next = row('b11', 'base', old.filePath, old.entityName!, `function ${old.entityName} rewrittenbody brand new words`, far(5));
      await v.deleteRows([{ id: 'b11', contentHash: contentHash(old.contextualizedContent) }]);
      await v.addChunks([next], { skipIndex: true });

      const byId = await v.getByIds(['b11']);
      assert.deepEqual(byId.map((c) => c.content), [next.content], 'one row per id, the new one');
      assert.deepEqual(ids(await v.fullTextSearch('alpha11', 10)), [], 'old text gone');
      assert.deepEqual(ids(await v.phraseSearch('alpha11 plain words', 10)), [], 'old phrase gone');
      assert.deepEqual(ids(await v.fullTextSearch('rewrittenbody', 10)), ['b11']);
      assert.ok(!ids(await v.vectorSearch(old.embedding, { limit: 10, nprobes: 1 })).includes('b11'), 'old vector gone');
      assert.equal(ids(await v.vectorSearch(next.embedding, { limit: 1, nprobes: 1 }))[0], 'b11');
      const byEntity = await v.getChunksByEntity([{ repoName: 'base', filePath: old.filePath, entityName: old.entityName }]);
      assert.deepEqual(byEntity.map((s) => s.chunk.content), [next.content]);
      const byFile = (await v.getChunksByFile('base', old.filePath)).filter((c) => c.id === 'b11');
      assert.deepEqual(byFile.map((c) => c.content), [next.content]);
      assert.deepEqual((await v.searchByEntityName([old.entityName!], 10)).map((s) => s.chunk.content), [next.content]);
      assert.deepEqual(ids(await v.phraseSearch('rewrittenbody brand new', 10)), [], 'new phrase: not before optimize');
      await v.optimizeIndexes();
      assert.deepEqual(ids(await v.phraseSearch('rewrittenbody brand new', 10)), ['b11']);
    });
  });

  it('optimize afterwards changes no other result', async (t) => {
    await withTable(t, async (v) => {
      await v.addChunks(fresh, { skipIndex: true });
      await v.deleteChunksByIds(['b7', 'n1']);
      const snapshot = async () => ({
        n0: await reads(v, fresh[0], n0Probe),
        n1: await reads(v, fresh[1], n1Probe),
        b7: await reads(v, baseRows[7], b7Probe),
        top: ids(await v.vectorSearch(fresh[2].embedding, { limit: 10 })),
        fts: ids(await v.fullTextSearch('plain words', 10, "repoName = 'base'")).length,
      });
      const before = await snapshot();
      await v.optimizeIndexes();
      assert.equal(await v.hasUnindexedRows(), false);
      assert.deepEqual(await snapshot(), { ...before, n0: { ...before.n0, phraseSearch: true } });
    });
  });
});
