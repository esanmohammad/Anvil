/**
 * Side index read path: the merging
 * executor per spec kind against an independent merge of each table's own
 * full answer; pinned snapshots (a writer's newer versions are never read; a
 * version whose files are gone is "snapshot-gone"); the search host's
 * snapshot map (previous snapshot kept for its grace time, dropped on a newer
 * swap, a fold-in generation warmed even with warm-up off); host bytes equal
 * the local merge; and the retriever end to end on the real write path, in
 * local and host mode: a removed function never comes back, a retriever
 * reads one generation for a whole retrieve(), and `snapshot-gone` costs one
 * rebind and retry, a second one "search temporarily unavailable".
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { buildKBFromPath, embedFromPath, getRetriever, invalidateRetriever, refreshRetriever } from '../indexer.js';
import { VectorStore } from '../vector-store.js';
import { FsBlobStore } from '../storage/fs-blob-store.js';
import { LocalExecutor, rowsFromIPC, type QuerySpec } from '../table-executor.js';
import { MergingExecutor } from '../side-index/merging-executor.js';
import { openSnapshot } from '../side-index/snapshot.js';
import { pinnedVersionOf } from '../side-index/rollback.js';
import { readSideManifest, writeSideManifest, type SideManifest } from '../side-index/manifest.js';
import { startSearchHost, type SearchHost } from '../search-host/server.js';
import { RemoteExecutor, SearchHostClient, SearchUnavailableError, SnapshotGoneError, searchHostClient } from '../search-host/client.js';
import type { KnowledgeConfig } from '../config.js';
import type { CodeChunk } from '../types.js';
import { fn, withKbFixture, type KbFixture } from './kb-fixture.js';

const quiet = () => {};
const sock = () => join(tmpdir(), `kc-si-${randomBytes(4).toString('hex')}.sock`);

async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}

function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return body().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const json = (rows: any[]): string[] => rows.map((r) => JSON.stringify(typeof r.toJSON === 'function' ? r.toJSON() : r));

// ---------------------------------------------------------------------------
// The merging executor on two raw tables
// ---------------------------------------------------------------------------

/** main: 60 rows (two deleted, two sharing one vector); side: 15 rows, one
 *  sharing that vector. Integer vectors, so distances are exact. */
async function rawPair() {
  const lancedb = await import('@lancedb/lancedb');
  const dir = join(tmpdir(), `kc-mx-${randomBytes(4).toString('hex')}`);
  const db = await lancedb.connect(dir);
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
  const row = (id: string, i: number) => ({
    id,
    text: `${words[i % 5]} ${words[(i * 3) % 5]} ${i % 4 === 0 ? 'bravo bravo' : 'item'} n${i}`,
    vector: [i % 13, (i * i) % 17, (i * 7) % 19, 1],
  });
  const tie = [3, 3, 3, 3];
  const mainRows = [...Array.from({ length: 58 }, (_, i) => row(`m${String(i).padStart(2, '0')}`, i)),
    { ...row('m-tie-b', 100), vector: tie }, { ...row('m-tie-a', 101), vector: tie }];
  const sideRows = [...Array.from({ length: 14 }, (_, i) => row(`s${String(i).padStart(2, '0')}`, 200 + i)),
    { ...row('s-tie', 300), vector: tie }];
  const main = await db.createTable('chunks', mainRows);
  const side = await db.createTable('chunks_side', sideRows);
  for (const t of [main, side]) await t.createIndex('text', { config: lancedb.Index.fts({ withPosition: true }) });
  await main.delete("id IN ('m05', 'm07')");
  return { lancedb, dir, db, main, side, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The merge computed from each table's full answer: union, sorted by
 *  `key` (asc for vector, desc for text kinds), ties main before side, then id. */
async function expectedRows(main: any, side: any, spec: QuerySpec): Promise<Array<{ id: string; key: number; t: number }>> {
  const all = { ...spec, limit: 10_000 } as QuerySpec;
  const m = await new LocalExecutor(main).run(all);
  const s = await new LocalExecutor(side).run(all);
  const key = spec.kind === 'vector' ? '_distance' : '_score';
  const tagged = [...m.map((r: any) => ({ id: r.id, key: r[key], t: 0 })), ...s.map((r: any) => ({ id: r.id, key: r[key], t: 1 }))];
  if (spec.kind !== 'scan') {
    const sign = spec.kind === 'vector' ? 1 : -1;
    tagged.sort((a, b) => sign * (a.key - b.key) || a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return tagged;
}

/** `got` is the first `limit` rows of the merge. Lance picks freely among
 *  rows of one table that tie at its own limit cut, so in the last key group
 *  the rows need only be some of that group's rows, in the merge's order of
 *  tables (main before side). Everything before it must match exactly. */
async function assertMerged(got: any[], main: any, side: any, spec: QuerySpec, label: string): Promise<void> {
  const want = await expectedRows(main, side, spec);
  const n = Math.min(spec.limit ?? want.length, want.length);
  assert.equal(got.length, n, `${label}: row count`);
  if (spec.kind === 'scan') return assert.deepEqual(got.map((r) => r.id), want.slice(0, n).map((w) => w.id), label);
  const key = spec.kind === 'vector' ? '_distance' : '_score';
  assert.deepEqual(got.map((r) => r[key]), want.slice(0, n).map((w) => w.key), `${label}: keys`);
  const last = n > 0 ? want[n - 1].key : undefined;
  const exact = want.slice(0, n).filter((w) => w.key !== last).length;
  assert.deepEqual(got.slice(0, exact).map((r) => r.id), want.slice(0, exact).map((w) => w.id), `${label}: ids before the last tie group`);
  const group = want.filter((w) => w.key === last);
  const tail = got.slice(exact).map((r) => group.find((w) => w.id === r.id));
  assert.ok(tail.every((w) => w), `${label}: last tie group rows ${got.slice(exact).map((r) => r.id)} not in ${group.map((w) => w.id)}`);
  assert.deepEqual(tail.map((w) => w!.t), [...tail.map((w) => w!.t)].sort(), `${label}: main before side in the last tie group`);
}

describe('merging executor', () => {
  it('vector: union by distance, ties main before side then id; deleted rows never; k live rows', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const p = await rawPair();
    try {
      const ex = new MergingExecutor(new LocalExecutor(p.main), new LocalExecutor(p.side), { generation: 1 });
      const tie = await ex.run({ kind: 'vector', vector: Float32Array.from([3, 3, 3, 3]), nprobes: 1, select: ['id'], limit: 3 });
      assert.deepEqual(tie.map((r: any) => r.id), ['m-tie-a', 'm-tie-b', 's-tie']);
      for (let q = 0; q < 25; q++) {
        const vector = Float32Array.from([q % 13, (q * 5) % 17, (q * 11) % 19, 1]);
        for (const limit of [1, 5, 20]) {
          const spec: QuerySpec = { kind: 'vector', vector, nprobes: 1, select: ['id', 'text'], limit };
          const rows = await ex.run(spec);
          await assertMerged(rows, p.main, p.side, spec, `query ${q}, limit ${limit}`);
          assert.equal(rows.length, limit);
          assert.ok(!rows.some((r: any) => r.id === 'm05' || r.id === 'm07'), 'a deleted row was returned');
        }
      }
      const filtered: QuerySpec = { kind: 'vector', vector: Float32Array.from([1, 2, 3, 1]), nprobes: 1, select: ['id'], limit: 6, where: "text LIKE '%bravo%'" };
      await assertMerged(await ex.run(filtered), p.main, p.side, filtered, 'where applies to both tables');
    } finally { p.close(); }
  });

  it('fts / match / phrase: union by score descending; scan: main rows then side rows; limits', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const p = await rawPair();
    try {
      const ex = new MergingExecutor(new LocalExecutor(p.main), new LocalExecutor(p.side), { generation: 1 });
      const specs: QuerySpec[] = [
        { kind: 'fts', text: 'bravo', column: 'text', select: ['id', 'text'], limit: 7 },
        { kind: 'fts', text: 'echo delta', column: 'text', select: ['id'], limit: 12 },
        { kind: 'match', text: 'alpha charlie', column: 'text', select: ['id'], limit: 9 },
        { kind: 'match', text: 'echo charlie', column: 'text', and: true, select: ['id'], limit: 9 },
        { kind: 'phrase', text: 'bravo bravo', column: 'text', select: ['id'], limit: 10 },
        { kind: 'scan', where: "text LIKE '%item%'", select: ['id'], limit: 50 },
        { kind: 'scan', where: "id IN ('m00', 's03', 'm05', 'm59')", select: ['id'] },
      ];
      for (const spec of specs) {
        const got = await ex.run(spec);
        await assertMerged(got, p.main, p.side, spec, `${spec.kind} ${JSON.stringify((spec as any).text ?? spec.where)}`);
        assert.ok(got.length > 0, `${spec.kind}: some rows`);
      }
      const scan = (await ex.run({ kind: 'scan', where: "id IN ('s03', 'm00', 'm05')", select: ['id'] })).map((r: any) => r.id);
      assert.deepEqual(scan, ['m00', 's03'], 'scan: main rows first, deleted row absent');
      assert.equal(await ex.countRows(), 58 + 15);
      assert.deepEqual(await ex.listIndices(), await p.main.listIndices());
    } finally { p.close(); }
  });

  it('runArrow decodes to exactly the rows run returns (what the host sends)', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const p = await rawPair();
    try {
      const ex = new MergingExecutor(new LocalExecutor(p.main), new LocalExecutor(p.side), { generation: 1 });
      for (const spec of [
        { kind: 'vector', vector: Float32Array.from([2, 9, 4, 1]), nprobes: 1, select: ['id', 'text'], limit: 15 },
        { kind: 'fts', text: 'bravo', column: 'text', select: ['id', 'text'], limit: 15 },
        { kind: 'scan', where: "text LIKE '%alpha%'", select: ['id', 'text'] },
        { kind: 'scan', where: "id = 'nobody'", select: ['id', 'text'] },
      ] as QuerySpec[]) {
        assert.deepEqual(json(rowsFromIPC(await ex.runArrow(spec))), json(await ex.run(spec)), spec.kind);
      }
    } finally { p.close(); }
  });
});

// ---------------------------------------------------------------------------
// Snapshots on chunk tables with a manifest
// ---------------------------------------------------------------------------

function chunk(i: number, tag: string): CodeChunk & { embedding: number[] } {
  const text = `export function ${tag}Fn${i}() { return ${i}; }`;
  return {
    id: `${tag}-${i}`, filePath: `src/${tag}${i % 3}.ts`, repoName: 'r', project: 'p', startLine: i, endLine: i + 1,
    content: text, contextPrefix: '', contextualizedContent: text, language: 'typescript',
    entityType: 'function', entityName: `${tag}Fn${i}`, tokens: 5, imports: [], exports: [],
    embedding: [i % 7, (i * 3) % 11, 1, tag === 'base' ? 0 : 5],
  };
}

/** A main and side chunk table under `<base>/lancedb` and a way to publish
 *  manifests for their current versions, as the real writer does. */
async function chunkFixture() {
  const base = join(tmpdir(), `kc-sif-${randomBytes(4).toString('hex')}`);
  const config = { storage: { blob: { basePath: base } } } as KnowledgeConfig;
  const dir = join(base, 'lancedb');
  const main = new VectorStore(dir);
  await main.init({ healCorrupt: true });
  await main.addChunks(Array.from({ length: 40 }, (_, i) => chunk(i, 'base')));
  const side = new VectorStore(dir, undefined, undefined, undefined, { tableName: 'chunks_side' });
  await side.init();
  await side.addChunks([chunk(0, 'side')]);
  const blobs = new FsBlobStore(base);
  let generation = 0;
  const publish = async (opts: { foldEpoch?: number } = {}): Promise<SideManifest> => {
    const [mv, sv] = [await pinnedVersionOf(main.rawTable()), await pinnedVersionOf(side.rawTable())];
    const prev = await readSideManifest(blobs);
    const m: SideManifest = {
      format: 1, generation: ++generation, publishedAt: new Date().toISOString(),
      main: { ...mv, rows: await main.rawTable().countRows(), deletedRows: 0 },
      side: { ...sv, rows: await side.rawTable().countRows() },
      prev: prev ? { main: prev.main, side: prev.side } : null,
      commits: { r: `${generation}`.repeat(40).slice(0, 40) },
      foldEpoch: opts.foldEpoch ?? prev?.foldEpoch ?? 0, lastFoldAt: null, vectorIndex: null, blocked: {},
    };
    await writeSideManifest(blobs, m);
    return m;
  };
  /** One side run: delete `del` from main, add `add` to the side (indexed). */
  const write = async (del: string[], add: Array<CodeChunk & { embedding: number[] }>) => {
    if (del.length) await main.rawTable().delete(`id IN (${del.map((d) => `'${d}'`).join(',')})`);
    if (add.length) { await side.addChunks(add); await side.optimizeIndexes(); }
  };
  return { base, config, dir, main, side, blobs, publish, write, close: () => rmSync(base, { recursive: true, force: true }) };
}

const ids = (rows: any[]): string[] => rows.map((r: any) => r.id).sort();
const scanAll: QuerySpec = { kind: 'scan', where: "repoName = 'r'", select: ['id'] };

describe('snapshots', () => {
  it('read exactly the pinned versions: a writer\'s newer versions are never read', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await chunkFixture();
    try {
      const g1 = await f.publish();
      const lancedb = await import('@lancedb/lancedb');
      const snap = await openSnapshot(await lancedb.connect(f.dir), g1);
      const before = ids(await snap.executor.run(scanAll));
      await f.write(['base-1', 'base-2'], [chunk(1, 'side'), chunk(2, 'side')]); // unpublished
      assert.deepEqual(ids(await snap.executor.run(scanAll)), before);
      assert.equal(await snap.executor.countRows(), 41);
      const g2 = await f.publish();
      const snap2 = await openSnapshot(await lancedb.connect(f.dir), g2);
      const after = ids(await snap2.executor.run(scanAll));
      assert.ok(after.includes('side-1') && !after.includes('base-1'));
      assert.deepEqual(ids(await snap.executor.run(scanAll)), before, 'the older snapshot is unchanged');
    } finally { f.close(); }
  });

  it('the side\'s vector queries use main\'s index distance type', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const lancedb = await import('@lancedb/lancedb');
    const dir = join(tmpdir(), `kc-dt-${randomBytes(4).toString('hex')}`);
    try {
      const db = await lancedb.connect(dir);
      const rows = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, vector: [1 + (i % 7), 1 + ((i * 3) % 11), 1 + ((i * 5) % 13), 2] }));
      const main = await db.createTable('chunks', rows);
      await main.createIndex('vector', { config: lancedb.Index.ivfFlat({ distanceType: 'cosine', numPartitions: 2 }) });
      const side = await db.createTable('chunks_side', [{ id: 's0', vector: [9, 1, 1, 1] }, { id: 's1', vector: [1, 9, 2, 3] }]);
      const m = {
        format: 1, generation: 7, publishedAt: '', main: { version: await main.version(), versionTime: '', rows: 300, deletedRows: 0 },
        side: { version: await side.version(), versionTime: '', rows: 2 }, prev: null, commits: {}, foldEpoch: 0, lastFoldAt: null, vectorIndex: null, blocked: {},
      } as SideManifest;
      const snap = await openSnapshot(db, m);
      const q = [2, 1, 1, 1];
      const got = (await snap.executor.run({ kind: 'vector', vector: Float32Array.from(q), nprobes: 2, select: ['id'], limit: 400 }))
        .filter((r: any) => r.id.startsWith('s'));
      const cos = (a: number[], b: number[]) => 1 - a.reduce((s, x, i) => s + x * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
      assert.equal(got.length, 2);
      for (const r of got) {
        const v = r.id === 's0' ? [9, 1, 1, 1] : [1, 9, 2, 3];
        assert.ok(Math.abs(r._distance - cos(q, v)) < 1e-5, `${r.id}: ${r._distance} is the cosine distance ${cos(q, v)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a pinned version whose files were cleaned up reads as SnapshotGoneError', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await chunkFixture();
    try {
      const g1 = await f.publish();
      const lancedb = await import('@lancedb/lancedb');
      const snap = await openSnapshot(await lancedb.connect(f.dir), g1);
      await f.side.rawTable().delete('true');
      await f.side.rawTable().optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) });
      await assert.rejects(snap.executor.run(scanAll), (err: unknown) => err instanceof SnapshotGoneError && err instanceof SearchUnavailableError);
    } finally { f.close(); }
  });
});

describe('search host snapshots', () => {
  async function hostOn(f: Awaited<ReturnType<typeof chunkFixture>>, opts: { previousSnapshotMs?: number } = {}) {
    const logs: string[] = [];
    const host = await startSearchHost({ socketPath: sock(), config: f.config, pollMs: 0, swapWarmup: { enabled: false }, log: (l) => logs.push(l), ...opts });
    const client = new SearchHostClient(host.socketPath);
    return { host, client, logs, at: (g?: number) => new RemoteExecutor(client, 'p', g), close: async () => { client.close(); await host.close(); } };
  }

  it('serves the named generation; keeps the previous one for its grace time, then snapshot-gone', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, async () => {
      const f = await chunkFixture();
      const h = await hostOn(f, { previousSnapshotMs: 400 });
      try {
        const g1 = await f.publish();
        const info = (await h.client.request({ op: 'snapshot', project: 'p' })).header.result as any;
        assert.equal(info.generation, g1.generation);
        assert.deepEqual(info.commits, g1.commits);
        const warmed = h.logs.findIndex((l) => l.includes(`warmed generation ${g1.generation} (opened)`));
        assert.ok(warmed >= 0 && warmed < h.logs.findIndex((l) => l.includes(`opened "p" at generation ${g1.generation}`)), 'a new host warms the snapshot before serving it');
        const v1 = ids(await h.at(g1.generation).run(scanAll));
        await f.write(['base-3'], [chunk(3, 'side')]);
        const g2 = await f.publish();
        assert.deepEqual(ids(await h.at(g1.generation).run(scanAll)), v1, 'before the swap');
        await h.host.refresh();
        assert.deepEqual(ids(await h.at(g1.generation).run(scanAll)), v1, 'previous snapshot still served');
        const v2 = ids(await h.at(g2.generation).run(scanAll));
        assert.ok(v2.includes('side-3') && !v2.includes('base-3'));
        assert.deepEqual(ids(await h.at().run(scanAll)), v2, 'a request naming no generation reads the current one');
        assert.equal(await h.at(g2.generation).countRows(), 40 - 1 + 2);
        await new Promise((r) => setTimeout(r, 500));
        await assert.rejects(h.at(g1.generation).run(scanAll), (err: unknown) => err instanceof SnapshotGoneError);
        await assert.rejects(h.at(999).run(scanAll), (err: unknown) => err instanceof SnapshotGoneError, 'an unknown generation');
        assert.ok(h.logs.some((l) => l.includes(`dropped generation ${g1.generation}`)));
      } finally { await h.close(); f.close(); }
    });
  });

  it('a newer swap drops the previous-but-one at once; a fold-in generation is warmed with warm-up off', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, async () => {
      const f = await chunkFixture();
      const h = await hostOn(f, { previousSnapshotMs: 60_000 });
      try {
        const g1 = await f.publish();
        await h.at(g1.generation).countRows(); // opens the table on g1
        await f.write(['base-4'], [chunk(4, 'side')]);
        const g2 = await f.publish();
        await h.host.refresh();
        assert.ok(!h.logs.some((l) => l.includes(`warmed generation ${g2.generation}`)), 'a side-run generation is not warmed with warm-up off');
        await h.at(g1.generation).countRows();
        await f.write([], [chunk(5, 'side')]);
        const g3 = await f.publish({ foldEpoch: 1 });
        await h.host.refresh();
        assert.ok(h.logs.some((l) => l.includes(`warmed generation ${g3.generation} (fold-in)`)), h.logs.join('\n'));
        await assert.rejects(h.at(g1.generation).countRows(), (err: unknown) => err instanceof SnapshotGoneError);
        assert.equal(await h.at(g2.generation).countRows(), 41, 'the previous generation is kept');
      } finally { await h.close(); f.close(); }
    });
  });

  it('host bytes decode to the rows of the local merge for every spec kind', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, async () => {
      const f = await chunkFixture();
      const h = await hostOn(f);
      try {
        await f.write(['base-6', 'base-9'], [chunk(6, 'side'), chunk(9, 'side'), chunk(11, 'side')]);
        const g = await f.publish();
        const lancedb = await import('@lancedb/lancedb');
        const local = (await openSnapshot(await lancedb.connect(f.dir), g)).executor;
        const cols = ['id', 'repoName', 'filePath', 'startLine', 'contextualizedContent'];
        const specs: QuerySpec[] = [
          { kind: 'vector', vector: Float32Array.from([3, 2, 1, 5]), nprobes: 4, select: [...cols, '_distance'], limit: 12 },
          { kind: 'vector', vector: Float32Array.from([1, 1, 1, 0]), nprobes: 4, select: cols, limit: 5, where: "filePath = 'src/side0.ts'" },
          { kind: 'fts', text: 'return', column: 'contextualizedContent', select: cols, limit: 20 },
          { kind: 'match', text: 'sideFn9 baseFn1', column: 'contextualizedContent', select: cols, limit: 8 },
          { kind: 'phrase', text: 'return 9', column: 'contextualizedContent', select: cols, limit: 8 },
          { kind: 'scan', where: "repoName = 'r'", select: cols },
          { kind: 'scan', where: "entityName IN ('sideFn6', 'baseFn6', 'baseFn7')", select: cols, limit: 2 },
        ];
        for (const spec of specs) {
          const remote = rowsFromIPC(await h.at(g.generation).runArrow(spec));
          assert.deepEqual(json(remote), json(await local.run(spec)), spec.kind);
        }
      } finally { await h.close(); f.close(); }
    });
  });

  it('a held snapshot whose files are gone answers snapshot-gone and the host reopens on the current manifest', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, async () => {
      const f = await chunkFixture();
      const h = await hostOn(f, { previousSnapshotMs: 60_000 });
      try {
        const g1 = await f.publish();
        await h.at(g1.generation).countRows();
        await f.write(['base-8'], []);
        await f.side.rawTable().delete('true');
        await f.side.addChunks([chunk(12, 'side')]);
        const g2 = await f.publish();
        await h.host.refresh();
        await f.side.rawTable().optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) });
        await assert.rejects(h.at(g1.generation).run(scanAll), (err: unknown) => err instanceof SnapshotGoneError);
        await assert.rejects(h.at(g1.generation).run(scanAll), (err: unknown) => err instanceof SnapshotGoneError, 'dropped');
        assert.ok(ids(await h.at(g2.generation).run(scanAll)).includes('side-12'));
      } finally { await h.close(); f.close(); }
    });
  });

  it('flag off: no request carries a snapshot, and op snapshot answers null', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, async () => {
      const f = await chunkFixture();
      const h = await hostOn(f);
      try {
        await f.publish(); // a manifest the flag-off host must not read
        const sent: any[] = [];
        const orig = h.client.request.bind(h.client);
        h.client.request = (hd, body) => { sent.push(hd); return orig(hd, body); };
        const store = VectorStore.withExecutor(new RemoteExecutor(h.client, 'p'));
        assert.equal((await store.getStats())?.rowCount, 40, 'reads the latest chunks only');
        await store.fullTextSearch('return', 5);
        assert.ok(sent.length > 0 && sent.every((hd) => !('snapshot' in hd)));
        assert.equal((await h.client.request({ op: 'snapshot', project: 'p' })).header.result, null);
      } finally { await h.close(); f.close(); }
    });
  });
});

// ---------------------------------------------------------------------------
// The retriever end to end, on the real write path
// ---------------------------------------------------------------------------

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };

async function run(f: KbFixture): Promise<SideManifest> {
  await withEnv({ CODE_SEARCH_SEARCH_HOST_SOCKET: undefined }, async () => {
    await buildKBFromPath(f.project, f.ws, { config: f.config });
    await embedFromPath(f.project, { config: f.config });
  });
  return (await readSideManifest(f.storage().blobs))!;
}

const texts = async (f: KbFixture, query: string, mode: 'bm25' | 'vector' = 'bm25') => {
  const r = await getRetriever(f.project, f.config);
  return (await r.retrieve(query, { mode })).chunks.map((c) => c.chunk.content);
};
const has = (xs: string[], s: string) => xs.some((x) => x.includes(s));

describe('retriever on snapshots', () => {
  it('local mode: a removed function is never found after its removal is published; older retrievers keep their generation', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('alpha', { 'src/a.ts': fn('keepAlphaFn') + fn('markerGoneFn'), 'src/b.ts': fn('otherBetaFn') });
      const g1 = await run(f);
      await invalidateRetriever(f.project);
      const r1 = await getRetriever(f.project, f.config);
      assert.equal(r1.snapshot?.generation, g1.generation);
      assert.deepEqual(r1.snapshot?.commits, g1.commits);
      assert.ok(has(await texts(f, 'markerGoneFn'), 'markerGoneFn'));

      f.write('alpha', 'src/a.ts', fn('keepAlphaFn') + fn('freshAddedFn'));
      f.commit('alpha');
      const g2 = await run(f);
      assert.ok(g2.generation > g1.generation);
      // r1 is bound to g1 and stays there until the retriever is replaced.
      assert.ok(has((await r1.retrieve('markerGoneFn', { mode: 'bm25' })).chunks.map((c) => c.chunk.content), 'markerGoneFn'));
      await refreshRetriever(f.project, f.config);
      const r2 = await getRetriever(f.project, f.config);
      assert.equal(r2.snapshot?.generation, g2.generation);
      for (const mode of ['bm25', 'vector'] as const) {
        assert.ok(!has(await texts(f, 'markerGoneFn', mode), 'markerGoneFn'), `${mode}: the removed function was returned`);
      }
      assert.ok(has(await texts(f, 'freshAddedFn'), 'freshAddedFn'));

      // A write no manifest names (a run in progress) is invisible.
      const side = new VectorStore(join(f.storage().basePath, 'lancedb'), undefined, undefined, undefined, { tableName: 'chunks_side' });
      await side.init();
      const ghost = { ...chunk(1, 'ghost'), repoName: 'alpha', content: fn('ghostUnpublishedFn'), contextualizedContent: fn('ghostUnpublishedFn'), entityName: 'ghostUnpublishedFn', embedding: Array(8).fill(0.5) };
      await side.addChunks([ghost]);
      await invalidateRetriever(f.project);
      assert.ok(!has(await texts(f, 'ghostUnpublishedFn'), 'ghostUnpublishedFn'));
      assert.equal((await getRetriever(f.project, f.config)).snapshot?.generation, g2.generation);
    }));
  });

  it('host mode: one generation per retrieve() across a swap; snapshot-gone costs one rebind and retry; twice is "search temporarily unavailable"', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('alpha', { 'src/a.ts': fn('keepAlphaFn') + fn('markerGoneFn'), 'src/b.ts': fn('otherBetaFn') });
      const g1 = await run(f);
      const logs: string[] = [];
      const host: SearchHost = await startSearchHost({ socketPath: sock(), config: f.config, pollMs: 0, previousSnapshotMs: 60_000, swapWarmup: { enabled: false }, log: (l) => logs.push(l) });
      try {
        await withEnv({ CODE_SEARCH_SEARCH_HOST_SOCKET: host.socketPath }, async () => {
          const client = searchHostClient(host.socketPath);
          const sent: Array<{ op: string; snapshot?: number }> = [];
          const orig = client.request.bind(client);
          let onRun: (() => Promise<void>) | null = null;
          client.request = async (hd, body) => {
            if (hd.op === 'run') {
              sent.push({ op: hd.op, snapshot: hd.snapshot });
              const hook = onRun; onRun = null;
              if (hook) await hook();
            }
            return orig(hd, body);
          };
          await invalidateRetriever(f.project);
          const r1 = await getRetriever(f.project, f.config);
          assert.equal(r1.snapshot?.generation, g1.generation);

          // A side run publishes g2 and the host swaps during r1's retrieve().
          f.write('alpha', 'src/a.ts', fn('keepAlphaFn') + fn('freshAddedFn'));
          f.commit('alpha');
          const g2 = await withEnv({ CODE_SEARCH_SEARCH_HOST_SOCKET: undefined }, () => run(f));
          onRun = () => host.refresh();
          sent.length = 0;
          const during = (await r1.retrieve('markerGoneFn')).chunks.map((c) => c.chunk.content);
          assert.ok(sent.length > 1 && sent.every((s) => s.snapshot === g1.generation), JSON.stringify(sent));
          assert.ok(has(during, 'markerGoneFn'), 'the call read g1 throughout');

          // g1 is dropped: r1's next call gets snapshot-gone once, rebinds to g2 and runs again.
          (host as any).previousSnapshotMs = 0;
          (host as any).sweep((host as any).opened.get(f.project));
          sent.length = 0;
          const after = (await r1.retrieve('markerGoneFn')).chunks.map((c) => c.chunk.content);
          // The first call's reads (sent at once) name g1; every read after them g2.
          const firstG2 = sent.findIndex((s) => s.snapshot !== g1.generation);
          assert.ok(firstG2 > 0, JSON.stringify(sent));
          assert.ok(sent.slice(firstG2).every((s) => s.snapshot === g2.generation), JSON.stringify(sent));
          assert.ok(!has(after, 'markerGoneFn'), 'the retry read g2');
          assert.equal((await getRetriever(f.project, f.config)).snapshot?.generation, g2.generation);

          // Every snapshot is lost: the second loss is "search temporarily unavailable".
          const entry = (host as any).opened.get(f.project);
          const real = (host as any).onSnapshot.bind(host);
          (host as any).onSnapshot = async (e: any, g: number | undefined, read: any) => {
            if (g !== undefined) throw new SnapshotGoneError(g);
            return real(e, g, read);
          };
          try {
            const r2 = await getRetriever(f.project, f.config);
            await assert.rejects(r2.retrieve('keepAlphaFn'), (err: unknown) => err instanceof SearchUnavailableError && !(err instanceof SnapshotGoneError));
          } finally {
            (host as any).onSnapshot = real;
          }
          assert.ok(entry);
          client.request = orig;
        });
      } finally {
        await invalidateRetriever(f.project);
        await host.close();
      }
    }));
  });
});
