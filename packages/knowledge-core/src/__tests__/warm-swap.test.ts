/**
 * Warm before swap: the warm-up set (400 specs, seeded,
 * regenerated on retrain or model change, never from calibration queries), the
 * host's reopen with the flag on (queries during warm-up run on the old handle;
 * swap after the stop rule; budget and cap stops; a reopen to the same version
 * is dropped; an error in warm-up still swaps) and the page-cache reader.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { VectorStore } from '../vector-store.js';
import { FsBlobStore } from '../storage/fs-blob-store.js';
import type { StorageBundle } from '../storage/index.js';
import type { KnowledgeConfig } from '../config.js';
import type { CodeChunk } from '../types.js';
import type { QuerySpec, TableExecutor } from '../table-executor.js';
import { startSearchHost, type SearchHost, type SwapWarmupOptions } from '../search-host/server.js';
import { RemoteExecutor, SearchHostClient } from '../search-host/client.js';
import {
  WARMUP_CHUNK_COLUMNS, WARMUP_FTS_COLUMNS, WARMUP_SET_KEY, newDatasetFiles, readIntoPageCache, readWarmupSet, writeWarmupSet,
  type StoredWarmupSet,
} from '../warmup-set.js';

async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}

const quiet = () => {};

function chunk(i: number, tag = 'base'): CodeChunk & { embedding: number[] } {
  const text = `export function ${tag}Fn${i}() { return ${i}; }`;
  return {
    id: `${tag}-${i}`, filePath: `src/f${i % 5}.ts`, repoName: `repo${i % 3}`, project: 'p', startLine: i, endLine: i + 1,
    content: text, contextPrefix: '', contextualizedContent: text, language: 'typescript',
    entityType: 'function', entityName: `${tag}Fn${i}`, tokens: 5, imports: [], exports: [],
    embedding: [i % 7, (i * 3) % 11, 1, tag === 'base' ? 0 : 5],
  };
}

/** A writer's store over `rows` chunks, its blobs, and (optionally) a host. */
async function fixture(rows: number, opts: { host?: SwapWarmupOptions; withSet?: boolean } = {}) {
  const base = join(tmpdir(), `kc-ws-${randomBytes(4).toString('hex')}`);
  const config = { storage: { blob: { basePath: base } } } as KnowledgeConfig;
  const writer = new VectorStore(join(base, 'lancedb'));
  await writer.init({ healCorrupt: true });
  await writer.addChunks(Array.from({ length: rows }, (_, i) => chunk(i)), { skipIndex: true });
  await writer.ensureFtsIndex();
  const blobs = new FsBlobStore(base);
  const storage = { blobs } as unknown as StorageBundle;
  let generation = 1;
  await blobs.putJson('index_generation', { generation });
  if (opts.withSet) await writeWarmupSet(storage, writer, { seed: 6, log: quiet });
  const logs: string[] = [];
  let host: SearchHost | undefined;
  let client: SearchHostClient | undefined;
  let reader: VectorStore | undefined;
  if (opts.host) {
    const socketPath = join(tmpdir(), `kc-ws-${randomBytes(4).toString('hex')}.sock`);
    host = await startSearchHost({ socketPath, config, pollMs: 0, swapWarmup: { enabled: true, ...opts.host }, log: (m) => logs.push(m) });
    client = new SearchHostClient(socketPath);
    reader = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
    await reader.getStats(); // opens the table on the host
  }
  return {
    base, storage, blobs, writer, host: host!, reader: reader!, logs,
    bump: () => blobs.putJson('index_generation', { generation: ++generation }),
    rowCount: async () => (await reader!.getStats())?.rowCount,
    close: async () => {
      client?.close();
      await host?.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

const hostVersion = (host: SearchHost) => host.stats().tables[0].version;

describe('warm-up set', () => {
  it('has 400 specs of the four kinds, deterministic for a seed, kept while nothing changed', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(600);
    try {
      await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
      const first = await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY);
      assert.equal(first!.specs.length, 400);
      const kinds = (s: StoredWarmupSet) => ({
        vector: s.specs.filter((x) => x.kind === 'vector' && !x.where).length,
        vectorRepo: s.specs.filter((x) => x.kind === 'vector' && x.where).length,
        term: s.specs.filter((x) => x.kind === 'match').length,
        phrase: s.specs.filter((x) => x.kind === 'phrase').length,
      });
      assert.deepEqual(kinds(first!), { vector: 200, vectorRepo: 50, term: 100, phrase: 50 });
      // Every 40 consecutive entries mix kinds: the first round is not all one kind.
      assert.ok(new Set(first!.specs.slice(0, 40).map((s) => s.kind)).size >= 3);
      for (const s of first!.specs) {
        if (s.kind === 'vector' && s.where) assert.ok(s.where.startsWith("repoName IN ('repo"));
        if (s.kind === 'phrase') assert.ok(s.text.split(' ').length >= 2 && s.text.split(' ').length <= 4);
        if (s.kind === 'match') assert.ok(s.text.length >= 4);
      }
      const decoded = await readWarmupSet(f.blobs);
      const v = decoded!.find((s) => s.kind === 'vector') as Extract<QuerySpec, { kind: 'vector' }>;
      assert.equal(v.vector.length, 4);

      // Same inputs, same seed: same specs after the blob is removed.
      await f.blobs.delete(WARMUP_SET_KEY);
      await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
      const again = await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY);
      assert.deepEqual(again!.specs, first!.specs);
      // Another seed: another set.
      await f.blobs.delete(WARMUP_SET_KEY);
      await writeWarmupSet(f.storage, f.writer, { seed: 7, log: quiet });
      assert.notDeepEqual((await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY))!.specs, first!.specs);

      // Nothing changed: the stored set is kept, not rewritten.
      await f.blobs.putJson(WARMUP_SET_KEY, { ...again!, createdAt: 'kept' });
      await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
      assert.equal((await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY))!.createdAt, 'kept');
    } finally { await f.close(); }
  });

  it('is regenerated when the index was retrained or the embedding model changed', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(450);
    try {
      const stamp = async () => (await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY))!.createdAt;
      const rewrite = async () => {
        await new Promise((r) => setTimeout(r, 5));
        await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
        return stamp();
      };
      await f.blobs.putJson('index_stats.json', { repos: [{ name: 'repo0' }] });
      await f.blobs.putJson('repo0/index_meta.json', { embeddingModel: 'model-a' });
      await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
      const t0 = await stamp();
      assert.equal(await rewrite(), t0, 'unchanged identity keeps the set');

      await f.blobs.putJson('vector_index.json', { rowsAddedSinceTrain: 0, trainedAt: '2026-12-01T00:00:00Z' });
      const t1 = await rewrite();
      assert.notEqual(t1, t0, 'a retrain regenerates');
      assert.equal(await rewrite(), t1);

      await f.blobs.putJson('vector_index.json', { rowsAddedSinceTrain: 0, trainedAt: '2026-12-02T00:00:00Z' });
      const t2 = await rewrite();
      assert.notEqual(t2, t1, 'a second retrain regenerates');

      await f.blobs.putJson('repo0/index_meta.json', { embeddingModel: 'model-b' });
      const t3 = await rewrite();
      assert.notEqual(t3, t2, 'a model change regenerates');
      assert.equal((await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY))!.embeddingModel, 'model-b');
    } finally { await f.close(); }
  });

  it('never reads calibration_queries.json', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(450);
    try {
      await f.blobs.putJson('calibration_queries.json', ['zzcalibrationmarker query one', 'zzcalibrationmarker two']);
      const seen: string[] = [];
      for (const m of ['getJson', 'getText', 'getBytes', 'exists', 'iterateNdjson'] as const) {
        const orig = (f.blobs as any)[m].bind(f.blobs);
        (f.blobs as any)[m] = (...args: any[]) => { seen.push(String(args[0])); return orig(...args); };
      }
      await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
      await readWarmupSet(f.blobs);
      assert.ok(seen.length > 0);
      assert.ok(!seen.some((k) => k.includes('calibration_queries')), `read ${seen.join(', ')}`);
      assert.ok(!JSON.stringify(await f.blobs.getJson(WARMUP_SET_KEY)).includes('zzcalibrationmarker'));
    } finally { await f.close(); }
  });

  it('selects the columns the retriever selects', async () => {
    const recorded: QuerySpec[] = [];
    const exec: TableExecutor = {
      run: async (s) => { recorded.push(s); return []; },
      runArrow: async () => new Uint8Array(0),
      listIndices: async () => [{ name: 'entityName_ngram_idx', indexType: 'FTS', columns: ['entityName'] }],
      countRows: async () => 0,
    };
    const store = VectorStore.withExecutor(exec);
    await store.vectorSearch([1, 2, 3, 4], { limit: 50 });
    await store.phraseSearch('two words', 20);
    await store.searchByEntitySubstring('someName', 20);
    const vec = recorded.find((s) => s.kind === 'vector')!;
    const phrase = recorded.find((s) => s.kind === 'phrase')!;
    const match = recorded.find((s) => s.kind === 'match' && s.column === 'entityName')!;
    assert.deepEqual(vec.select, [...WARMUP_CHUNK_COLUMNS, '_distance']);
    assert.deepEqual(phrase.select, WARMUP_FTS_COLUMNS);
    assert.deepEqual(match.select, WARMUP_FTS_COLUMNS);
    assert.equal((match as any).limit, 80);
  });
});

describe('page-cache read', () => {
  it('lists files newer than the handle, vector index files first, and stops at the byte cap', async () => {
    const dir = join(tmpdir(), `kc-pc-${randomBytes(4).toString('hex')}`);
    try {
      const put = (rel: string, size: number, mtime: number) => {
        const p = join(dir, rel);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, Buffer.alloc(size, 1));
        utimesSync(p, mtime, mtime);
      };
      put('data/new.lance', 3 << 20, 2000);
      put('_indices/aaa/page_data.lance', 1 << 20, 2000);
      put('_indices/bbb/index.idx', 2 << 20, 2000);
      put('_indices/bbb/auxiliary.idx', 1 << 20, 2000);
      put('data/old.lance', 1 << 20, 500);
      const files = await newDatasetFiles(dir, 1000 * 1000);
      assert.deepEqual(files.map((f) => f.path.slice(dir.length + 1)), [
        '_indices/bbb/auxiliary.idx', '_indices/bbb/index.idx', '_indices/aaa/page_data.lance', 'data/new.lance',
      ]);
      const all = await readIntoPageCache(files, { maxBytes: Infinity, maxSeconds: 60 });
      assert.equal(all.bytes, 7 << 20);
      const capped = await readIntoPageCache(files, { maxBytes: 3 << 20, maxSeconds: 60 });
      assert.equal(capped.bytes, 3 << 20);
      assert.equal((await readIntoPageCache(files, { maxBytes: Infinity, maxSeconds: 0 })).bytes, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('host reopen with warm-up on', () => {
  /** Adds rows (a new table version) and moves the generation. */
  async function newVersion(f: Awaited<ReturnType<typeof fixture>>, n = 3) {
    await f.writer.addChunks(Array.from({ length: n }, (_, i) => chunk(i, 'fresh')), { skipIndex: true });
    await f.bump();
  }

  it('runs live queries on the old handle during warm-up, then swaps after two steady rounds', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inWarmup = new Promise<void>((r) => { entered = r; });
    const rounds = new Set<number>();
    const f = await fixture(450, {
      withSet: true,
      host: {
        seconds: 60,
        measureMs: async (_ms, ctx) => {
          if (ctx.handle === 'current') return 1;
          rounds.add(ctx.round);
          entered();
          await gate;
          return 1;
        },
      },
    });
    try {
      const before = (await f.rowCount())!;
      const v0 = hostVersion(f.host);
      await newVersion(f);
      const refreshing = f.host.refresh('p');
      await inWarmup;
      // Live queries answer from the old version while the new one warms.
      assert.equal(await f.rowCount(), before);
      assert.equal(hostVersion(f.host), v0);
      release();
      await refreshing;
      assert.equal(await f.rowCount(), before + 3);
      const warmed = f.logs.find((l) => l.includes('warmed version'))!;
      assert.match(warmed, /"p" warmed version \d+ in [\d.]+ s \(80 queries, page cache [\d.]+ GB in [\d.]+ s; stop: steady\)/);
      assert.deepEqual([...rounds].sort(), [0, 1]);
      assert.ok(hostVersion(f.host) > v0);
    } finally { release(); await f.close(); }
  });

  it('a slow new handle swaps when the time budget runs out', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(450, {
      withSet: true,
      host: {
        seconds: 0.4,
        measureMs: async (ms, ctx) => {
          if (ctx.handle === 'current') return 1;
          await new Promise((r) => setTimeout(r, 10));
          return 50 + ms;
        },
      },
    });
    try {
      const before = (await f.rowCount())!;
      await newVersion(f);
      await f.host.refresh('p');
      assert.match(f.logs.find((l) => l.includes('warmed version'))!, /stop: budget\)/);
      assert.equal(await f.rowCount(), before + 3);
    } finally { await f.close(); }
  });

  it('stops after the spec cap and swaps', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(450, {
      withSet: true,
      host: { seconds: 60, maxSpecs: 100, measureMs: (ms, ctx) => (ctx.handle === 'current' ? 1 : 50 + ms) },
    });
    try {
      const before = (await f.rowCount())!;
      await newVersion(f);
      await f.host.refresh('p');
      assert.match(f.logs.find((l) => l.includes('warmed version'))!, /\(100 queries, .*stop: cap\)/);
      assert.equal(await f.rowCount(), before + 3);
    } finally { await f.close(); }
  });

  it('drops a reopen that finds the same version: no swap, no warm-up', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(450, { withSet: true, host: { seconds: 60 } });
    try {
      const entry = (f.host as any).opened.get('p');
      const handle = entry.table;
      const version = hostVersion(f.host);
      await f.bump(); // a new generation with no new rows
      await f.host.refresh('p');
      assert.equal(entry.table, handle, 'the warm handle is kept');
      assert.equal(hostVersion(f.host), version);
      assert.ok(f.logs.some((l) => l.includes('unchanged at version')));
      assert.ok(!f.logs.some((l) => l.includes('warmed version')));
    } finally { await f.close(); }
  });

  it('swaps anyway when the warm-up fails', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    for (const how of ['unreadable set', 'queries fail', 'timing hook throws']) {
      const f = await fixture(450, {
        host: {
          seconds: 60, maxSpecs: 80,
          ...(how === 'timing hook throws' ? { measureMs: () => { throw new Error('boom'); } } : {}),
        },
      });
      try {
        if (how === 'unreadable set') await f.blobs.putJson(WARMUP_SET_KEY, { version: 1, specs: [null] });
        else {
          await writeWarmupSet(f.storage, f.writer, { seed: 6, log: quiet });
          if (how === 'queries fail') {
            const set = (await f.blobs.getJson<StoredWarmupSet>(WARMUP_SET_KEY))!;
            set.specs = set.specs.map((s) => ({ ...s, select: ['noSuchColumn'] }) as any);
            await f.blobs.putJson(WARMUP_SET_KEY, set);
          }
        }
        const before = (await f.rowCount())!;
        await newVersion(f);
        await f.host.refresh('p');
        assert.equal(await f.rowCount(), before + 3, how);
        assert.ok(f.logs.some((l) => /warming "p" failed|query failed|warmed version/.test(l)), how);
      } finally { await f.close(); }
    }
  });

  it('with no stored set it reads the page cache and swaps', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(100, { host: { seconds: 60 } });
    try {
      const before = (await f.rowCount())!;
      await newVersion(f);
      await f.host.refresh('p');
      assert.match(f.logs.find((l) => l.includes('warmed version'))!, /\(0 queries, page cache [\d.]+ GB in [\d.]+ s; stop: none\)/);
      assert.equal(await f.rowCount(), before + 3);
    } finally { await f.close(); }
  });

  it('with the flag off the reopen is as before: no warm-up lines', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(100, { host: { enabled: false } });
    try {
      const before = (await f.rowCount())!;
      await newVersion(f);
      await f.host.refresh('p');
      assert.equal(await f.rowCount(), before + 3);
      assert.ok(f.logs.some((l) => /now at version \d+ \(refresh\)/.test(l)));
      assert.ok(!f.logs.some((l) => l.includes('warmed') || l.includes('unchanged')));
    } finally { await f.close(); }
  });
});
