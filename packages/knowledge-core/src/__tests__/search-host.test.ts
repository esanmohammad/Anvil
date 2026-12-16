/**
 * Search host (search-host plan §4.2–4.5, §4.9 2/5): the frame codec on split,
 * coalesced, oversized and malformed input; the host on a real Unix socket
 * (unknown ops, a broken stream, mode 0600, a stale socket file); refresh
 * semantics (the writer's new rows are invisible until the index generation
 * changes or refresh() — and a query already running finishes on its
 * snapshot); the concurrency limits; and the client's failure handling (a
 * lost connection retried once on the restarted host, "search temporarily
 * unavailable" when no host comes back, the reply timeout).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { VectorStore } from '../vector-store.js';
import { HybridRetriever } from '../retriever.js';
import { FsBlobStore } from '../storage/fs-blob-store.js';
import { resolveStorage } from '../storage/resolve.js';
import type { KnowledgeConfig } from '../config.js';
import type { CodeChunk, EmbeddingProvider } from '../types.js';
import { FrameDecoder, FrameError, encodeFrame, type Frame } from '../search-host/protocol.js';
import { startSearchHost, type SearchHost } from '../search-host/server.js';
import { RemoteExecutor, SearchHostClient, SearchUnavailableError, searchHostClient } from '../search-host/client.js';

const sockPath = () => join(tmpdir(), `kc-sh-${randomBytes(4).toString('hex')}.sock`);
const quiet = () => {};

async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}

function chunk(i: number, tag = 'base'): CodeChunk & { embedding: number[] } {
  const text = `export function ${tag}Fn${i}() { return ${i}; }`;
  return {
    id: `${tag}-${i}`, filePath: `src/f${i % 5}.ts`, repoName: 'r', project: 'p', startLine: i, endLine: i + 1,
    content: text, contextPrefix: '', contextualizedContent: text, language: 'typescript',
    entityType: 'function', entityName: `${tag}Fn${i}`, tokens: 5, imports: [], exports: [],
    embedding: [i % 7, (i * 3) % 11, 1, tag === 'base' ? 0 : 5],
  };
}

/** A writer's store and a search host over `base`, project 'p'. */
async function fixture(rows: number, hostOpts: { pollMs?: number; maxQueries?: number; maxVectorQueries?: number } = {}) {
  const base = join(tmpdir(), `kc-shf-${randomBytes(4).toString('hex')}`);
  const config = { storage: { blob: { basePath: base } } } as KnowledgeConfig;
  const writer = new VectorStore(join(base, 'lancedb'));
  await writer.init({ healCorrupt: true });
  await writer.addChunks(Array.from({ length: rows }, (_, i) => chunk(i)), { skipIndex: true });
  const blobs = new FsBlobStore(base);
  let generation = 1;
  await blobs.putJson('index_generation', { generation });
  const socketPath = sockPath();
  const host = await startSearchHost({ socketPath, config, pollMs: hostOpts.pollMs ?? 0, ...hostOpts, log: quiet });
  const client = new SearchHostClient(socketPath);
  const reader = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
  return {
    base, config, writer, host, client, reader, socketPath,
    bumpGeneration: () => blobs.putJson('index_generation', { generation: ++generation }),
    rowCount: async () => (await reader.getStats())?.rowCount,
    close: async () => {
      client.close();
      await host.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** Holds the host's queries on project 'p' at a gate; each query takes the
 *  table snapshot it was given when it started, as a real one does. */
function gateQueries(host: SearchHost) {
  const entry = (host as any).opened.get('p');
  assert.ok(entry, 'the table is open');
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let started = 0;
  const wrap = (exec: any) => ({
    runArrow: async (spec: unknown) => { started++; await gate; return exec.runArrow(spec); },
  });
  entry.executor = wrap(entry.executor);
  return { open, started: () => started };
}

async function until(fn: () => boolean | Promise<boolean>, ms = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A raw connection to a host, reading reply frames. */
async function rawConnection(path: string) {
  const socket: Socket = connect(path);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const frames: Frame[] = [];
  const decoder = new FrameDecoder();
  let ended = false;
  socket.on('data', (c: Buffer) => frames.push(...decoder.push(c)));
  socket.on('close', () => { ended = true; });
  socket.on('error', () => {});
  return { socket, frames, ended: () => ended };
}

describe('frame codec', () => {
  const frames = [
    encodeFrame({ id: 1, op: 'run', spec: { kind: 'scan' } }, Buffer.from([1, 2, 3])),
    encodeFrame({ id: 2, op: 'countRows', project: 'ü-proj' }),
    encodeFrame({ id: 3, ok: true }, Buffer.alloc(70_000, 7)),
  ];
  const all = Buffer.concat(frames);
  const check = (got: Frame[]) => {
    assert.deepEqual(got.map((f) => f.header.id), [1, 2, 3]);
    assert.deepEqual([...got[0].body], [1, 2, 3]);
    assert.equal(got[1].header.project, 'ü-proj');
    assert.equal(got[1].body.length, 0);
    assert.equal(got[2].body.length, 70_000);
    assert.ok(got[2].body.every((b) => b === 7));
  };

  it('decodes frames split at every byte', () => {
    const d = new FrameDecoder();
    const got: Frame[] = [];
    for (let i = 0; i < all.length; i++) got.push(...d.push(all.subarray(i, i + 1)));
    check(got);
  });

  it('decodes frames coalesced into one read, and arbitrary chunkings', () => {
    check(new FrameDecoder().push(all));
    for (const size of [3, 7, 4096, 65_537]) {
      const d = new FrameDecoder();
      const got: Frame[] = [];
      for (let i = 0; i < all.length; i += size) got.push(...d.push(all.subarray(i, i + size)));
      check(got);
    }
  });

  it('rejects an oversized frame, a header longer than its frame, a non-JSON header', () => {
    assert.throws(() => encodeFrame({ id: 1 }, Buffer.alloc(200), 100), FrameError);
    const big = Buffer.alloc(8);
    big.writeUInt32BE(64 * 1024 * 1024 + 1, 0);
    assert.throws(() => new FrameDecoder().push(big), FrameError);
    const tooShort = Buffer.alloc(12);
    tooShort.writeUInt32BE(8, 0);
    tooShort.writeUInt32BE(9, 4);
    assert.throws(() => new FrameDecoder().push(tooShort), FrameError);
    const notJson = Buffer.concat([Buffer.from([0, 0, 0, 7, 0, 0, 0, 3]), Buffer.from('{x}')]);
    assert.throws(() => new FrameDecoder().push(notJson), /not JSON/);
  });
});

describe('search host on a socket', () => {
  it('listens with mode 0600 over a stale socket file; answers split and coalesced requests; rejects unknown ops', async () => {
    const path = sockPath();
    writeFileSync(path, 'left behind by a crashed host');
    const host = await startSearchHost({ socketPath: path, pollMs: 0, log: quiet });
    try {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      const c = await rawConnection(path);
      const req = (id: number, op: string) => encodeFrame({ id, op });
      // One request written a byte at a time, then two in one write.
      const one = req(1, 'stats');
      for (let i = 0; i < one.length; i++) c.socket.write(one.subarray(i, i + 1));
      c.socket.write(Buffer.concat([req(2, 'nope'), req(3, 'stats')]));
      await until(() => c.frames.length === 3, 5_000, 'three replies');
      const byId = new Map(c.frames.map((f) => [f.header.id, f.header]));
      assert.equal(byId.get(1).ok, true);
      assert.equal(byId.get(1).result.pid, process.pid);
      assert.equal(byId.get(2).ok, false);
      assert.match(byId.get(2).error, /unknown op "nope"/);
      assert.equal(byId.get(3).ok, true);
      c.socket.destroy();
    } finally {
      await host.close();
    }
  });

  it('answers an oversized frame with an error and hangs up', async () => {
    const path = sockPath();
    const host = await startSearchHost({ socketPath: path, pollMs: 0, log: quiet });
    try {
      const c = await rawConnection(path);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(64 * 1024 * 1024 + 1, 0);
      c.socket.write(head);
      await until(() => c.ended(), 5_000, 'the host to close the connection');
      assert.equal(c.frames.length, 1);
      assert.equal(c.frames[0].header.id, 0);
      assert.match(c.frames[0].header.error, /exceeds/);
      // The host still serves other connections.
      const ok = await new SearchHostClient(path).request({ op: 'stats' });
      assert.equal(ok.header.ok, true);
    } finally {
      await host.close();
    }
  });

  it('a project with no table reads as a store with no table: no rows, no stats', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const base = join(tmpdir(), `kc-shn-${randomBytes(4).toString('hex')}`);
    const path = sockPath();
    const host = await startSearchHost({ socketPath: path, config: { storage: { blob: { basePath: base } } } as KnowledgeConfig, pollMs: 0, log: quiet });
    const client = new SearchHostClient(path);
    try {
      const remote = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
      const local = new VectorStore(join(base, 'lancedb'));
      await local.init();
      for (const s of [local, remote]) {
        assert.deepEqual(await s.vectorSearch([1, 2, 3, 4]), []);
        assert.deepEqual(await s.fullTextSearch('anything'), []);
        assert.deepEqual(await s.getByIds(['x']), []);
        assert.equal(await s.getStats(), null);
        assert.equal(await s.hasData(), false);
      }
    } finally {
      client.close();
      await host.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('search host refresh', () => {
  it('serves the writer\'s new rows only after the generation changes or refresh()', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20, { pollMs: 100 });
    try {
      assert.equal(await f.rowCount(), 20);
      await f.writer.addChunks([chunk(0, 'fresh'), chunk(1, 'fresh')], { skipIndex: true });
      await new Promise((r) => setTimeout(r, 400)); // several polls: the generation is unchanged
      assert.equal(await f.rowCount(), 20, 'a write alone is not served (it may be half of a run)');
      assert.deepEqual(await f.reader.getByIds(['fresh-0']), []);

      await f.bumpGeneration();
      await until(async () => (await f.rowCount()) === 22, 5_000, 'the poll to pick up the new generation');
      assert.equal((await f.reader.getByIds(['fresh-0']))[0]?.id, 'fresh-0');
      const version = f.host.stats().tables[0].version;

      await f.writer.addChunks([chunk(2, 'fresh')], { skipIndex: true });
      assert.equal(await f.rowCount(), 22);
      await f.host.refresh();
      assert.equal(await f.rowCount(), 23, 'refresh() moves to the latest version');
      assert.ok(f.host.stats().tables[0].version > version);
    } finally {
      await f.close();
    }
  });

  it('a query already running finishes on its snapshot; the next one sees the new version', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20);
    try {
      assert.equal(await f.rowCount(), 20); // opens the table
      const gate = gateQueries(f.host);
      const running = f.reader.getByIds(['base-3', 'fresh-0']);
      await until(() => gate.started() === 1, 5_000, 'the query to start');
      // Meanwhile the writer finishes a run: base-3 deleted, fresh-0 added.
      await f.writer.deleteChunksByIds(['base-3']);
      await f.writer.addChunks([chunk(0, 'fresh')], { skipIndex: true });
      await f.bumpGeneration();
      await f.host.refresh();
      gate.open();
      assert.deepEqual((await running).map((c) => c.id), ['base-3'], 'the old snapshot');
      assert.deepEqual((await f.reader.getByIds(['base-3', 'fresh-0'])).map((c) => c.id), ['fresh-0'], 'the new snapshot');
    } finally {
      await f.close();
    }
  });

  it('serves a table the writer re-created (corrupt-store heal) after the generation changes', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20, { pollMs: 100 });
    try {
      // The host is a few versions in; the re-created table starts at 1.
      for (let i = 0; i < 3; i++) await f.writer.addChunks([chunk(i, 'more')], { skipIndex: true });
      await f.bumpGeneration();
      await until(async () => (await f.rowCount()) === 23, 5_000, 'the host at the latest version');
      assert.ok(f.host.stats().tables[0].version > 1);
      rmSync(join(f.base, 'lancedb'), { recursive: true, force: true });
      const healed = new VectorStore(join(f.base, 'lancedb'));
      await healed.init({ healCorrupt: true });
      await healed.addChunks([chunk(0, 'fresh'), chunk(1, 'fresh'), chunk(2, 'fresh')], { skipIndex: true });
      await f.bumpGeneration();
      await until(async () => (await f.rowCount()) === 3, 5_000, 'the re-created table');
      assert.deepEqual((await f.reader.getByIds(['fresh-1'])).map((c) => c.id), ['fresh-1']);
    } finally {
      await f.close();
    }
  });
});

describe('search host stats', () => {
  it('report the cache budget from the config and MALLOC_ARENA_MAX from the environment', async () => {
    const arenas = process.env.MALLOC_ARENA_MAX;
    const budgeted = { storage: { blob: { basePath: join(tmpdir(), 'kc-unused') }, cache: { dir: tmpdir(), maxBytes: 64 * 1048576, mode: 'ram' } } } as KnowledgeConfig;
    const a = await startSearchHost({ socketPath: sockPath(), config: budgeted, pollMs: 0, log: quiet });
    const b = await startSearchHost({ socketPath: sockPath(), pollMs: 0, log: quiet });
    try {
      process.env.MALLOC_ARENA_MAX = '4';
      assert.equal(a.stats().cache.maxBytes, 64 * 1048576);
      assert.equal(a.stats().mallocArenaMax, '4');
      delete process.env.MALLOC_ARENA_MAX;
      assert.equal(b.stats().cache.maxBytes, null, 'no budget: LanceDB defaults');
      assert.equal(b.stats().mallocArenaMax, null);
    } finally {
      if (arenas === undefined) delete process.env.MALLOC_ARENA_MAX;
      else process.env.MALLOC_ARENA_MAX = arenas;
      await a.close();
      await b.close();
    }
  });
});

describe('search host concurrency limits', () => {
  it('runs at most maxQueries at once; the next one waits, then completes', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20, { maxQueries: 2 });
    try {
      assert.equal(await f.rowCount(), 20);
      const gate = gateQueries(f.host);
      const queries = [0, 1, 2].map((i) => f.reader.getByIds([`base-${i}`]));
      await until(() => gate.started() === 2 && f.host.stats().queued === 1, 5_000, 'two running, one queued');
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(gate.started(), 2, 'the third waits');
      assert.equal(f.host.stats().inFlight, 2);
      gate.open();
      assert.deepEqual((await Promise.all(queries)).map((r) => r.map((c) => c.id)), [['base-0'], ['base-1'], ['base-2']]);
      const s = f.host.stats();
      assert.equal(s.inFlight, 0);
      assert.equal(s.queued, 0);
      assert.ok(s.queueWaitMs.max >= 100, `queue wait measured: ${JSON.stringify(s.queueWaitMs)}`);
      assert.equal(s.queries, 3);
    } finally {
      await f.close();
    }
  });

  it('runs at most maxVectorQueries vector queries; other queries pass them', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20, { maxQueries: 4, maxVectorQueries: 1 });
    try {
      assert.equal(await f.rowCount(), 20);
      const gate = gateQueries(f.host);
      const v1 = f.reader.vectorSearch([1, 2, 1, 0], { limit: 3 });
      const v2 = f.reader.vectorSearch([2, 3, 1, 0], { limit: 3 });
      await until(() => gate.started() === 1 && f.host.stats().queued === 1, 5_000, 'one vector query running, one queued');
      const scan = f.reader.getByIds(['base-1']);
      await until(() => gate.started() === 2, 5_000, 'the scan to start past the queued vector query');
      assert.equal(f.host.stats().inFlightVector, 1);
      gate.open();
      assert.equal((await v1).length, 3);
      assert.equal((await v2).length, 3);
      assert.equal((await scan).length, 1);
    } finally {
      await f.close();
    }
  });
});

describe('search host client failures', () => {
  it('retries a request whose connection dropped once, on the restarted host', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20);
    let next: SearchHost | undefined;
    try {
      assert.equal(await f.rowCount(), 20);
      const gate = gateQueries(f.host);
      const pending = f.reader.getByIds(['base-5']);
      await until(() => gate.started() === 1, 5_000, 'the query to start');
      // The host dies mid-query; a new one comes up on the same socket.
      await f.host.close();
      setTimeout(() => {
        void startSearchHost({ socketPath: f.socketPath, config: f.config, pollMs: 0, log: quiet }).then((h) => { next = h; });
      }, 300);
      assert.deepEqual((await pending).map((c) => c.id), ['base-5']);
      assert.ok(next, 'answered by the new host');
      assert.equal(next!.stats().queries, 1);
    } finally {
      await next?.close();
      await f.close();
    }
  });

  it('fails with "search temporarily unavailable" when no host answers within the wait', async () => {
    const client = new SearchHostClient(sockPath(), { connectWaitMs: 300 });
    const started = Date.now();
    await assert.rejects(client.request({ op: 'stats' }), (err: Error) => {
      assert.ok(err instanceof SearchUnavailableError);
      assert.match(err.message, /search temporarily unavailable/);
      return true;
    });
    assert.ok(Date.now() - started >= 250, 'it waited for the host');
  });

  it('fails a request that gets no reply within the timeout, without dropping the connection', async () => {
    const path = sockPath();
    let connections = 0;
    const silent = createServer((s) => { connections++; s.on('data', () => {}); });
    await new Promise<void>((r) => silent.listen(path, () => r()));
    const client = new SearchHostClient(path, { timeoutMs: 200 });
    try {
      await assert.rejects(client.request({ op: 'stats' }), /did not answer within/);
      await assert.rejects(client.request({ op: 'stats' }), /did not answer within/);
      assert.equal(connections, 1, 'one persistent connection');
    } finally {
      client.close();
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it('a store\'s reads fail with "search temporarily unavailable" while no host answers; none reads as no rows', async () => {
    const store = VectorStore.withExecutor(new RemoteExecutor(new SearchHostClient(sockPath(), { connectWaitMs: 200 }), 'p'));
    const reads: Array<[string, () => Promise<unknown>]> = [
      ['vectorSearch', () => store.vectorSearch([1, 2, 3, 4])],
      ['fullTextSearch', () => store.fullTextSearch('createOrder')],
      ['phraseSearch', () => store.phraseSearch('create an order now')],
      ['searchByEntityName', () => store.searchByEntityName(['createOrder'])],
      ['searchByEntitySubstring', () => store.searchByEntitySubstring('createOrder')],
      ['getByIds', () => store.getByIds(['c1'])],
      ['getChunksByEntity', () => store.getChunksByEntity([{ repoName: 'r', filePath: 'f.ts' }])],
      ['getChunksByFile', () => store.getChunksByFile('r', 'f.ts')],
      ['fileChunkRanges', () => store.fileChunkRanges([{ repoName: 'r', filePath: 'f.ts' }])],
    ];
    await Promise.all(reads.map(([name, read]) => assert.rejects(read(), SearchUnavailableError, name)));
    // search_exact's retrieval (bm25 mode) fails too, instead of finding nothing.
    const embedder = { name: 'stub', dimensions: 4, embedSingle: async () => [1, 2, 3, 4] } as unknown as EmbeddingProvider;
    const retriever = new HybridRetriever(store, embedder, null, { maxChunks: 10, maxTokens: 40000, hybridWeights: { vector: 0.5, bm25: 0.5, graph: 0.2 } });
    await assert.rejects(retriever.retrieve('createOrder', { mode: 'bm25' }), SearchUnavailableError);
  });

  it('a search the host doesn\'t answer fails after one reply timeout, as "search temporarily unavailable"', async () => {
    const path = sockPath();
    let requests = 0;
    const silent = createServer((s) => {
      const decoder = new FrameDecoder();
      s.on('data', (c: Buffer) => { requests += decoder.push(c).length; });
    });
    await new Promise<void>((r) => silent.listen(path, () => r()));
    const client = new SearchHostClient(path, { timeoutMs: 200 });
    try {
      const store = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
      await assert.rejects(store.fullTextSearch('createOrder'), (err: Error) => {
        assert.ok(err instanceof SearchUnavailableError, String(err));
        assert.match(err.message, /search temporarily unavailable \(search host did not answer within/);
        return true;
      });
      assert.equal(requests, 1, 'the index list timed out; no FTS query waited out a second timeout');
    } finally {
      client.close();
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it('forgets an outage at a store\'s first search: once the host is back, the search uses the table\'s indexes', async (t) => {
    if (!(await lanceAvailable())) return t.skip('lancedb unavailable');
    const f = await fixture(20);
    const socketPath = sockPath(); // no host there yet
    const client = new SearchHostClient(socketPath, { connectWaitMs: 200 });
    let late: SearchHost | undefined;
    try {
      await f.writer.ensureFtsIndex();
      // "base fn" matches only identifier parts (baseFn3: base, fn, 3), which
      // only the split column's index holds.
      const want = (await f.reader.fullTextSearch('base fn', 50)).map((h) => h.chunk.id).sort();
      assert.equal(want.length, 20);
      const store = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
      await store.fullTextSearch('base fn', 50).catch(() => []);
      late = await startSearchHost({ socketPath, config: f.config, pollMs: 0, log: quiet });
      assert.deepEqual((await store.fullTextSearch('base fn', 50)).map((h) => h.chunk.id).sort(), want);
    } finally {
      client.close();
      await late?.close();
      await f.close();
    }
  });
});

describe('resolveStorage with CODE_SEARCH_SEARCH_HOST_SOCKET', () => {
  let recorded: any[];
  let path: string;
  let fake: ReturnType<typeof createServer>;
  before(async () => {
    recorded = [];
    path = sockPath();
    // A stand-in host: records requests, answers "no table".
    fake = createServer((s) => {
      const d = new FrameDecoder();
      s.on('data', (c: Buffer) => {
        for (const { header } of d.push(c)) {
          recorded.push(header);
          s.write(encodeFrame({ id: header.id, ok: true, noTable: true }));
        }
      });
    });
    await new Promise<void>((r) => fake.listen(path, () => r()));
  });
  after(async () => {
    searchHostClient(path).close(); // the process-wide client resolveStorage used
    await new Promise<void>((r) => fake.close(() => r()));
  });

  it('reads through the host (with the index config\'s nprobes / refineFactor) and refuses writes', async () => {
    process.env.CODE_SEARCH_SEARCH_HOST_SOCKET = path;
    try {
      const config = {
        storage: { blob: { basePath: join(tmpdir(), 'kc-unused') }, vector: { lancedb: { index: { nprobes: 3, refineFactor: 2 } } } },
      } as unknown as KnowledgeConfig;
      const { vectors } = resolveStorage('proj', config);
      await vectors.init();
      assert.deepEqual(await vectors.vectorSearch([0.5, 1.5], { limit: 4 }), []);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].op, 'run');
      assert.equal(recorded[0].project, 'proj');
      assert.equal(recorded[0].spec.kind, 'vector');
      assert.equal(recorded[0].spec.nprobes, 3);
      assert.equal(recorded[0].spec.refineFactor, 2);
      await assert.rejects(vectors.upsertChunks([chunk(1)]), /reads through a query executor/);
    } finally {
      delete process.env.CODE_SEARCH_SEARCH_HOST_SOCKET;
    }
    // Unset: a local store again.
    assert.equal((resolveStorage('proj') as any).vectors.executorOnly, false);
  });
});
