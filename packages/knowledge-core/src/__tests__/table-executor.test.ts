/**
 * VectorStore reads go through a query executor (search-host plan §4.1): each
 * read builds a QuerySpec, and `buildQuery` turns it into the LanceDB query
 * for every executor. Pins the query each shape builds, and that results via
 * a loopback executor — spec sent as JSON + Float32 bytes, rows back as Arrow
 * IPC — and via a RemoteExecutor on a search host over a Unix socket equal
 * the local ones for every read method, on a table with an IVF index, the
 * FTS and scalar indexes, and rows none of them holds yet.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { VectorStore } from '../vector-store.js';
import {
  LocalExecutor, buildQuery, decodeQuerySpec, encodeQuerySpec, rowsFromIPC,
  type IndexInfo, type QuerySpec, type TableExecutor,
} from '../table-executor.js';
import type { CodeChunk } from '../types.js';
import type { KnowledgeConfig } from '../config.js';
import { startSearchHost, type SearchHost } from '../search-host/server.js';
import { RemoteExecutor, SearchHostClient } from '../search-host/client.js';

/** A stand-in LanceDB table: records every builder call and answers each
 *  query with `rows`. Not thenable, like LanceDB's query builders. */
function recordingTable(rows: unknown[] = []) {
  const calls: unknown[][] = [];
  const builder: any = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'toArray') return async () => rows;
      return (...args: unknown[]) => { calls.push([prop, ...args]); return builder; };
    },
  });
  const table = {
    search: (...args: unknown[]) => { calls.push(['search', ...args]); return builder; },
    query: () => { calls.push(['query']); return builder; },
  };
  return { table, calls };
}

const CHUNK_COLUMNS = [
  'id', 'filePath', 'repoName', 'project', 'startLine', 'endLine', 'content', 'contextPrefix',
  'contextualizedContent', 'language', 'entityType', 'entityName', 'parentEntity', 'tokens',
];

async function lanceAvailable(t: { skip: (msg: string) => void }): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { t.skip('lancedb unavailable'); return false; }
}

describe('getChunksByFile', () => {
  it('selects the chunk columns, never the vector', async () => {
    const { table, calls } = recordingTable([{ id: 'a', content: 'x', entityName: 'f', tokens: 2, vector: [1, 2] }]);
    const store = new VectorStore('/unused');
    (store as any).table = table;
    const got = await store.getChunksByFile('r', 'f.ts');
    assert.deepEqual(got, [{ id: 'a', content: 'x', entityName: 'f', tokens: 2 }]);
    assert.deepEqual(calls, [
      ['query'],
      ['where', "repoName = 'r' AND filePath = 'f.ts'"],
      ['select', CHUNK_COLUMNS],
    ]);
  });
});

describe('buildQuery', () => {
  const sel = ['id', '_score'];
  const calls = async (spec: QuerySpec) => {
    const { table, calls: c } = recordingTable();
    await buildQuery(table, spec);
    return c;
  };

  it('vector: search, select, limit, nprobes, then refineFactor and where when given', async () => {
    const vector = Float32Array.from([1, 2]);
    assert.deepEqual(await calls({ kind: 'vector', vector, nprobes: 7, select: sel, limit: 5 }), [
      ['search', vector], ['select', sel], ['limit', 5], ['nprobes', 7],
    ]);
    assert.deepEqual(await calls({ kind: 'vector', vector, nprobes: 7, refineFactor: 3, select: sel, limit: 5, where: 'a = 1' }), [
      ['search', vector], ['select', sel], ['limit', 5], ['nprobes', 7], ['refineFactor', 3], ['where', 'a = 1'],
    ]);
  });

  it('fts: search(text, fts, column), select, limit, then where', async () => {
    assert.deepEqual(await calls({ kind: 'fts', text: 'q', column: 'c', select: sel, limit: 4 }), [
      ['search', 'q', 'fts', 'c'], ['select', sel], ['limit', 4],
    ]);
    assert.deepEqual(await calls({ kind: 'fts', text: 'q', column: 'c', select: sel, limit: 4, where: 'a = 1' }), [
      ['search', 'q', 'fts', 'c'], ['select', sel], ['limit', 4], ['where', 'a = 1'],
    ]);
  });

  it('match / phrase: fullTextSearch with a MatchQuery / PhraseQuery, select, limit, then where', async (t) => {
    if (!(await lanceAvailable(t))) return;
    const { MatchQuery, PhraseQuery } = await import('@lancedb/lancedb');
    for (const [spec, cls] of [
      [{ kind: 'match', text: 'q', column: 'c', and: true, select: sel, limit: 4, where: 'a = 1' }, MatchQuery],
      [{ kind: 'match', text: 'q', column: 'c', select: sel, limit: 4 }, MatchQuery],
      [{ kind: 'phrase', text: 'q r', column: 'c', select: sel, limit: 4, where: 'a = 1' }, PhraseQuery],
    ] as const) {
      const c = await calls(spec);
      assert.equal(c[0][0], 'query');
      assert.equal(c[1][0], 'fullTextSearch');
      assert.ok(c[1][1] instanceof cls, `${spec.kind} builds a ${cls.name}`);
      assert.deepEqual(c.slice(2), [['select', sel], ['limit', 4], ...(spec.where ? [['where', spec.where]] : [])]);
    }
  });

  it('scan: query, where, select, then limit when given', async () => {
    assert.deepEqual(await calls({ kind: 'scan', where: 'a = 1', select: sel }), [
      ['query'], ['where', 'a = 1'], ['select', sel],
    ]);
    assert.deepEqual(await calls({ kind: 'scan', where: 'a = 1', select: sel, limit: 9 }), [
      ['query'], ['where', 'a = 1'], ['select', sel], ['limit', 9],
    ]);
  });
});

describe('query spec wire form', () => {
  it('moves the vector into Float32 bytes and back, from any byte offset', () => {
    const spec: QuerySpec = { kind: 'vector', vector: Float32Array.from([0.1, -2.5, 3e-8]), nprobes: 3, select: ['id'], limit: 2 };
    const { spec: wire, body } = encodeQuerySpec(spec);
    assert.equal('vector' in wire, false);
    const framed = Buffer.alloc(body.byteLength + 1);
    framed.set(body, 1);
    assert.deepStrictEqual(decodeQuerySpec(JSON.parse(JSON.stringify(wire)), framed.subarray(1)), spec);
    const scan: QuerySpec = { kind: 'scan', where: 'a = 1', select: ['id'] };
    const enc = encodeQuerySpec(scan);
    assert.equal(enc.body.byteLength, 0);
    assert.deepStrictEqual(decodeQuerySpec(JSON.parse(JSON.stringify(enc.spec)), enc.body), scan);
  });
});

// ── Executor parity on a real table ─────────────────────────────────────────

const DIM = 16;
let seed = 11;
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = (): number => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const centers = Array.from({ length: 12 }, () => Array.from({ length: DIM }, () => gauss() * 3));
const near = (c: number[]): number[] => c.map((v) => v + gauss());

const WORDS = ['fetch', 'user', 'order', 'invoice', 'retry', 'parse', 'render', 'template', 'cache', 'queue', 'token', 'session'];
const cap = (w: string) => w[0].toUpperCase() + w.slice(1);
const pick = (i: number, k: number) => WORDS[(i * (k + 3) + k * 5) % WORDS.length];

/** Row `i`. Its name has a length no other row has, and both FTS columns a
 *  token count no other row has (the padding outgrows every other difference
 *  between rows: `padX` words on the original column, `Zz` identifier parts
 *  on the split one), so no two rows tie on a score or on the substring
 *  tier's (rank, length): LanceDB orders ties differently from one run to
 *  the next, which would make even two local runs differ. */
function row(id: string, i: number, extra = ''): CodeChunk & { embedding: number[] } {
  const repo = `r${i % 3}`;
  const kind = i % 5;
  const tail = 'Q'.repeat(i);
  const entityName = kind === 0 ? `${pick(i, 0).toUpperCase()}_${pick(i, 1).toUpperCase()}_COUNT${tail}`
    : kind === 1 ? `${['id', 'ok', 'db'][i % 3]}${tail}`
    : `${pick(i, 0)}${cap(pick(i, 1))}${cap(pick(i, 2))}${i % 4 === 0 ? 'Response' : ''}${tail}`;
  const parentEntity = kind === 3 ? `${cap(pick(i, 2))}Service` : undefined;
  const text = `export function ${entityName}() { /* ${pick(i, 1)} ${pick(i, 2)} failed to render template here ${extra} ${'padX '.repeat(10 * i)}${'Zz'.repeat(10 * (i + 1))} */ return ${pick(i, 0)}${cap(pick(i, 3))}(); }`;
  return {
    id, filePath: `src/${pick(i, 0)}/f${i % 7}.ts`, repoName: repo, project: 'p', startLine: i, endLine: i + 3,
    content: text, contextPrefix: `// ${repo}`, contextualizedContent: text, language: 'typescript',
    entityType: kind === 3 ? 'method' : 'function', entityName, parentEntity, tokens: 10 + (i % 9),
    imports: [], exports: [], embedding: near(centers[i % centers.length]),
  };
}

/** Sends each spec over a pretend wire — JSON plus Float32 bytes at an odd
 *  offset — to `host`'s runArrow and decodes the Arrow IPC reply. */
class LoopbackExecutor implements TableExecutor {
  readonly kinds = new Set<string>();
  readonly rows: any[] = [];
  constructor(private readonly host: TableExecutor) {}

  async run(spec: QuerySpec): Promise<any[]> {
    const rows = rowsFromIPC(await this.runArrow(spec));
    this.rows.push(...rows);
    return rows;
  }

  async runArrow(spec: QuerySpec): Promise<Uint8Array> {
    this.kinds.add(spec.kind);
    const { spec: wire, body } = encodeQuerySpec(spec);
    const framed = Buffer.alloc(body.byteLength + 1);
    framed.set(body, 1);
    const ipc = await this.host.runArrow(decodeQuerySpec(JSON.parse(JSON.stringify(wire)), framed.subarray(1)));
    return Uint8Array.from(ipc);
  }

  async listIndices(): Promise<IndexInfo[]> {
    return JSON.parse(JSON.stringify(await this.host.listIndices()));
  }

  async countRows(): Promise<number> {
    return JSON.parse(JSON.stringify(await this.host.countRows()));
  }
}

describe('executor parity — LocalExecutor vs loopback over Arrow IPC and a search host', () => {
  const base = join(tmpdir(), `kc-exec-${randomBytes(5).toString('hex')}`);
  const indexed = Array.from({ length: 200 }, (_, i) => row(`c${i}`, i));
  const unindexed = Array.from({ length: 20 }, (_, i) => row(`u${i}`, 200 + i, 'freshlyAddedMarker'));
  let local: VectorStore;
  let remote: VectorStore;
  let loopback: LoopbackExecutor;
  let hosted: VectorStore;
  let host: SearchHost;
  let client: SearchHostClient;
  let hostTable: any;
  let available = false;

  before(async () => {
    try { await import('@lancedb/lancedb'); } catch { return; }
    available = true;
    local = new VectorStore(join(base, 'lancedb'));
    await local.init({ healCorrupt: true });
    await local.addChunks(indexed, { skipIndex: true });
    assert.equal((await local.ensureVectorIndex({ minRows: 100 })).status, 'built');
    await local.ensureFtsIndex();
    await local.ensureScalarIndexes();
    // Rows no index holds yet: vector search and FTS scan them.
    await local.addChunks(unindexed, { skipIndex: true });
    assert.equal(await local.hasUnindexedRows(), true);

    const lancedb = await import('@lancedb/lancedb');
    hostTable = await (await lancedb.connect(join(base, 'lancedb'))).openTable('chunks');
    loopback = new LoopbackExecutor(new LocalExecutor(hostTable));
    remote = VectorStore.withExecutor(loopback);
    await remote.init();
    // The same table on a search host: project 'p' resolves to base/lancedb.
    const socketPath = join(tmpdir(), `kc-par-${randomBytes(4).toString('hex')}.sock`);
    host = await startSearchHost({ socketPath, config: { storage: { blob: { basePath: base } } } as KnowledgeConfig, pollMs: 0, log: () => {} });
    client = new SearchHostClient(socketPath);
    hosted = VectorStore.withExecutor(new RemoteExecutor(client, 'p'));
    await hosted.init();
    local.setCalibratedNprobes(4);
    remote.setCalibratedNprobes(4);
    hosted.setCalibratedNprobes(4);
  });
  after(async () => {
    client?.close();
    await host?.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** Same result through every store; returns it. */
  async function same<T>(call: (s: VectorStore) => Promise<T>): Promise<T> {
    const want = await call(local);
    assert.deepStrictEqual(await call(remote), want);
    assert.deepStrictEqual(await call(hosted), want, 'through the search host');
    return want;
  }
  const ids = (hits: Array<{ chunk: CodeChunk }>) => hits.map((h) => h.chunk.id);

  it('vectorSearch / vectorSearchIds', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    const q = indexed[17].embedding;
    assert.equal(ids(await same((s) => s.vectorSearch(q))).length, 20);
    assert.ok((await same((s) => s.vectorSearch(q, { limit: 5, filter: "repoName = 'r2'" }))).every((h) => h.chunk.repoName === 'r2'));
    await same((s) => s.vectorSearch(q, { limit: 10, nprobes: 1 }));
    const fresh = await same((s) => s.vectorSearch(unindexed[4].embedding, { limit: 50 }));
    assert.equal(fresh[0].chunk.id, 'u4', 'an unindexed row is found');
    assert.equal(fresh[0].score, 1);
    await same((s) => s.vectorSearchIds(q, 10, 2));
  });

  it('fullTextSearch: single identifier, words, snake_case, filter, unindexed rows, no hits', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    const ident = indexed.find((c) => /^[a-z]+[A-Z]/.test(c.entityName ?? ''))!.entityName!;
    assert.ok((await same((s) => s.fullTextSearch(ident, 10))).length > 0);
    assert.ok((await same((s) => s.fullTextSearch('render template session', 15))).length > 0);
    const snake = indexed.find((c) => (c.entityName ?? '').includes('_'))!.entityName!;
    assert.ok((await same((s) => s.fullTextSearch(snake, 10))).length > 0);
    assert.ok((await same((s) => s.fullTextSearch('fetch user', 10, "repoName = 'r1'"))).every((h) => h.chunk.repoName === 'r1'));
    const fresh = await same((s) => s.fullTextSearch('freshlyAddedMarker', 50));
    assert.ok(fresh.length > 0 && fresh.every((h) => h.chunk.id.startsWith('u')), 'unindexed rows are found');
    assert.deepEqual(await same((s) => s.fullTextSearch('zzzqqqxxx', 10)), []);
  });

  it('searchByEntityName / searchByEntitySubstring (trigram index and ILIKE scan)', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    const names = [indexed[2].entityName!, indexed[8].entityName!, unindexed[2].entityName!, 'noSuchName'];
    assert.ok((await same((s) => s.searchByEntityName(names, 20))).length > 0);
    await same((s) => s.searchByEntityName(names, 20, "repoName = 'r0'"));
    assert.ok((await same((s) => s.searchByEntitySubstring('Response', 10))).length > 0);
    assert.ok((await same((s) => s.searchByEntitySubstring('response', 10, "repoName = 'r2'"))).length > 0);
    assert.ok((await same((s) => s.searchByEntitySubstring('id', 10))).length > 0, 'short query: ILIKE scan');
    await same((s) => s.searchByEntitySubstring('_COUNT', 20));
  });

  it('phraseSearch', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    assert.ok((await same((s) => s.phraseSearch('failed to render template here', 20))).length > 0);
    await same((s) => s.phraseSearch('render template here freshlyAddedMarker', 20, "repoName = 'r1'"));
    assert.deepEqual(await same((s) => s.phraseSearch('template render failed', 20)), []);
  });

  it('getByIds / getChunksByEntity (batched) / getChunksByFile', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    assert.equal((await same((s) => s.getByIds(['c1', 'c150', 'u3', "it's-missing"]))).length, 3);
    const lookups = [...indexed.slice(0, 45), ...unindexed.slice(0, 5)].map((c, i) => ({
      repoName: c.repoName,
      filePath: c.filePath,
      ...(i % 6 === 5 ? {} : { entityName: c.parentEntity ? `${c.parentEntity}.${c.entityName}` : c.entityName }),
    }));
    assert.ok((await same((s) => s.getChunksByEntity(lookups))).length >= 50);
    const file = await same((s) => s.getChunksByFile(indexed[5].repoName, indexed[5].filePath));
    assert.ok(file.length > 0);
    assert.ok((await same((s) => s.getChunksByEntity(lookups, `repoName = '${indexed[0].repoName}'`))).length > 0);
    const ranges = await same((s) => s.fileChunkRanges([indexed[5], unindexed[0]].map((c) => ({ repoName: c.repoName, filePath: c.filePath }))));
    assert.ok(ranges.length >= 2);
  });

  it('getStats / hasData', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    assert.deepEqual(await same((s) => s.getStats()), { rowCount: 220 });
    assert.equal(await same((s) => s.hasData()), true);
  });

  it('every shape crossed the wire, and no read fetched the vector column', (t) => {
    if (!available) return t.skip('lancedb unavailable');
    assert.deepEqual([...loopback.kinds].sort(), ['fts', 'match', 'phrase', 'scan', 'vector']);
    assert.ok(loopback.rows.length > 0);
    assert.ok(loopback.rows.every((r) => !('vector' in r.toJSON())));
  });

  it('runArrow decodes to the rows run returns, empty results included', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    const exec = new LocalExecutor(hostTable);
    for (const spec of [
      { kind: 'vector', vector: Float32Array.from(indexed[3].embedding), nprobes: 4, select: [...CHUNK_COLUMNS, '_distance'], limit: 5 },
      { kind: 'fts', text: 'render', column: 'contextualizedContent', select: [...CHUNK_COLUMNS, '_score'], limit: 5 },
      { kind: 'scan', where: "id = 'none'", select: CHUNK_COLUMNS },
    ] as QuerySpec[]) {
      assert.deepStrictEqual(rowsFromIPC(await exec.runArrow(spec)), await exec.run(spec));
    }
  });

  it('match: `and` requires every term (on indexed rows)', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    // LanceDB applies the operator to indexed rows only, and drops terms the
    // index has never seen: hence two indexed words, and indexed rows only.
    const exec = new LocalExecutor(hostTable);
    const spec: QuerySpec = {
      kind: 'match', text: 'invoice session', column: 'contextualizedContent', select: ['id', 'content'], limit: 200, where: "id LIKE 'c%'",
    };
    const both = (r: any) => {
      const terms = new Set(String(r.content).toLowerCase().split(/[^a-z0-9]+/));
      return terms.has('invoice') && terms.has('session');
    };
    const any = await exec.run(spec);
    const all = await exec.run({ ...spec, and: true });
    assert.ok(all.length > 0 && all.every(both), 'and: every row has both words');
    assert.ok(any.some((r) => !both(r)), 'or: some row has one word only');
  });

  it('a store built on an executor opens nothing and refuses write-path methods', async (t) => {
    if (!available) return t.skip('lancedb unavailable');
    const store = VectorStore.withExecutor(loopback);
    await store.init();
    const c = unindexed[0];
    const writes: Array<[string, () => Promise<unknown>]> = [
      ['init(healCorrupt)', () => store.init({ healCorrupt: true })],
      ['upsertChunks', () => store.upsertChunks([c])],
      ['addChunks', () => store.addChunks([c])],
      ['ensureFtsIndex', () => store.ensureFtsIndex()],
      ['ensureScalarIndexes', () => store.ensureScalarIndexes()],
      ['ensureVectorIndex', () => store.ensureVectorIndex()],
      ['vectorIndexState', () => store.vectorIndexState()],
      ['hasUnindexedRows', () => store.hasUnindexedRows()],
      ['optimizeIndexes', () => store.optimizeIndexes()],
      ['deleteChunksByIds', () => store.deleteChunksByIds(['c1'])],
      ['deleteFileChunks', () => store.deleteFileChunks('p', 'r0', ['x.ts'])],
      ['deleteRows', () => store.deleteRows([{ id: 'c1', contentHash: 'x' }])],
      ['deleteRepoRows', () => store.deleteRepoRows('p', ['r0'])],
      ['getChunkIds', () => store.getChunkIds('p')],
      ['getFileRowHashes', () => store.getFileRowHashes('p', 'r0', ['x.ts'])],
      ['getVectorsByContentHash', () => store.getVectorsByContentHash(['ab'.repeat(32)])],
      ['vectorSearchExactIds', () => store.vectorSearchExactIds(c.embedding, 5)],
    ];
    for (const [name, write] of writes) {
      await assert.rejects(write(), /reads through a query executor/, `${name} throws`);
    }
    assert.equal(await hostTable.countRows(), 220, 'nothing was written');
  });
});
