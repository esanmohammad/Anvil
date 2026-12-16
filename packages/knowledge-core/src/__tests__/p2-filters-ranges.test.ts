/**
 * knowledge-core: dot-named repos, retrieve() `filter`, the `language`
 * scalar index, fileChunkRanges, getChunksByEntity's filter, loadProfilesByRepo.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverRepos, getRetriever, loadProfilesByRepo, VectorStore, FsBlobStore } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

const DIM = 8;
function row(id: string, repo: string, file: string, entity: string, start: number, parent?: string): CodeChunk & { embedding: number[] } {
  const embedding = new Array(DIM).fill(0); embedding[start % DIM] = 1;
  return {
    id, filePath: file, repoName: repo, project: 'p', startLine: start, endLine: start + 2,
    content: id, contextPrefix: '', contextualizedContent: `${entity} ${id}`, language: file.endsWith('.go') ? 'go' : 'typescript',
    entityType: 'function', entityName: entity, parentEntity: parent, tokens: 3, imports: [], exports: [], embedding,
  };
}

async function withStore(t: { skip: (m: string) => void }, body: (v: VectorStore, dir: string) => Promise<void>): Promise<void> {
  try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb unavailable'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'kc-p2-'));
  try {
    const v = new VectorStore(join(dir, 'lancedb'));
    await v.init({ healCorrupt: true });
    await body(v, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('discoverRepos: dot folders', () => {
  it('includes a dot-named repo with .git; skips a dot folder without .git, a dot file and .git itself', () => {
    const ws = mkdtempSync(join(tmpdir(), 'kc-disc-'));
    try {
      mkdirSync(join(ws, '.dotrepo', '.git'), { recursive: true });
      mkdirSync(join(ws, 'plain', '.git'), { recursive: true });
      mkdirSync(join(ws, '.nogit'));
      mkdirSync(join(ws, 'node_modules', 'x', '.git'), { recursive: true });
      writeFileSync(join(ws, '.repo-meta.tsv'), 'x\n');
      writeFileSync(join(ws, '.afile'), 'x\n');
      assert.deepEqual(discoverRepos(ws).map((r) => r.name).sort(), ['.dotrepo', 'plain']);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('indexing a dot-named repo', () => {
  it('indexes and searches .dotrepo like any other repo', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('.dotrepo', { 'a.ts': fn('dotRepoFunction') });
      f.repo('plain', { 'b.ts': fn('plainFunction') });
      await f.index();
      assert.deepEqual([...new Set((await f.rows()).map((c) => c.repoName))].sort(), ['.dotrepo', 'plain']);
      assert.deepEqual((await f.search('dotRepoFunction', ['.dotrepo'])).map((c) => c.repoName), ['.dotrepo']);
    });
  });
});

describe('retrieve with a filter', () => {
  it('ANDs the filter with the repo filter; every result satisfies both; a miss gives []', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('a', { 'one.ts': fn('sharedAlpha'), 'two.go': 'package a\n\nfunc sharedAlphaGo(x int) int {\n\treturn x * 2\n}\n', 'it\'s/q.ts': fn('sharedQuote') });
      f.repo('b', { 'three.ts': fn('sharedAlphaB'), 'four.go': 'package b\n\nfunc sharedAlphaBGo(x int) int {\n\treturn x * 3\n}\n' });
      await f.index();
      const r = await getRetriever(f.project, f.config);
      const run = async (filter?: string, repos?: string[]) =>
        (await r.retrieve('sharedAlpha', { mode: 'bm25', filter, repos })).chunks.map((c) => c.chunk);

      const all = await run();
      assert.ok(all.some((c) => c.language === 'go') && all.some((c) => c.language !== 'go'), 'fixture has both languages');

      const go = await run(`language IN ('go')`);
      assert.ok(go.length > 0 && go.every((c) => c.language === 'go'));

      const goInA = await run(`language IN ('go') AND regexp_like(filePath, '^two')`, ['a']);
      assert.ok(goInA.length > 0 && goInA.every((c) => c.repoName === 'a' && c.language === 'go' && c.filePath === 'two.go'));

      const bOnlyGo = await run(`language IN ('go')`, ['b']);
      assert.ok(bOnlyGo.length > 0 && bOnlyGo.every((c) => c.repoName === 'b' && c.language === 'go'));

      assert.deepEqual(await run(`regexp_like(filePath, 'no-such-path')`), []);

      const quoted = (await r.retrieve('sharedQuote', { mode: 'bm25', filter: `regexp_like(filePath, '^it''s/')` })).chunks.map((c) => c.chunk);
      assert.ok(quoted.length > 0 && quoted.every((c) => c.filePath === "it's/q.ts"));

      // No filter option: identical to the output without the key.
      const noKey = (await r.retrieve('sharedAlpha', { mode: 'bm25' })).chunks.map((c) => c.chunk.id);
      assert.deepEqual(all.map((c) => c.id), noKey);
    });
  });
});

describe('VectorStore: filters, ranges, language index', () => {
  it('getChunksByEntity ANDs the filter in every batch', async (t) => {
    await withStore(t, async (v) => {
      const rows = Array.from({ length: 45 }, (_, i) => row(`c${i}`, i % 2 ? 'r1' : 'r2', `f${i}.ts`, `e${i}`, i));
      await v.upsertChunks(rows);
      const lookups = rows.map((c) => ({ repoName: c.repoName, filePath: c.filePath, entityName: c.entityName }));
      assert.equal((await v.getChunksByEntity(lookups)).length, 45);
      const only = await v.getChunksByEntity(lookups, `repoName = 'r1'`);
      assert.equal(only.length, 22);
      assert.ok(only.every((s) => s.chunk.repoName === 'r1'));
    });
  });

  it('fileChunkRanges: exact pairs only, batched over 100 pairs, quotes work, unknown pairs give nothing', async (t) => {
    await withStore(t, async (v) => {
      const rows: Array<CodeChunk & { embedding: number[] }> = [];
      for (let i = 0; i < 130; i++) rows.push(row(`a${i}`, 'ra', `d/f${i}.ts`, `fn${i}`, i + 1));
      rows.push(row('ra-method', 'ra', 'd/f0.ts', 'render', 40, 'Card'));
      rows.push(row('rb-same', 'rb', 'd/f0.ts', 'other', 5)); // same path, other repo
      rows.push(row('rb-q', 'rb', "it's/x.go", 'quoted', 9));
      await v.upsertChunks(rows);

      const pairs = Array.from({ length: 130 }, (_, i) => ({ repoName: 'ra', filePath: `d/f${i}.ts` }));
      const out = await v.fileChunkRanges([...pairs, ...pairs]); // duplicates collapse
      assert.equal(out.length, 131, '130 files + the second chunk of f0');
      assert.ok(out.every((r) => r.repoName === 'ra'), 'the same path in rb is excluded');
      const method = out.find((r) => r.entityName === 'render')!;
      assert.deepEqual(method, { repoName: 'ra', filePath: 'd/f0.ts', startLine: 40, endLine: 42, entityName: 'render', parentEntity: 'Card', entityType: 'function' });
      assert.deepEqual(Object.keys(out[0]).sort(), ['endLine', 'entityName', 'entityType', 'filePath', 'parentEntity', 'repoName', 'startLine']);

      const q = await v.fileChunkRanges([{ repoName: 'rb', filePath: "it's/x.go" }]);
      assert.equal(q.length, 1);
      assert.equal(q[0].entityName, 'quoted');
      assert.deepEqual(await v.fileChunkRanges([{ repoName: 'rb', filePath: 'd/f1.ts' }]), [], 'exact pair: ra has d/f1.ts, rb does not');
      assert.deepEqual(await v.fileChunkRanges([]), []);
    });
  });

  it('ensureScalarIndexes builds a bitmap on language, once, and logs it once', async (t) => {
    await withStore(t, async (v, dir) => {
      await v.upsertChunks([row('c1', 'r', 'a.go', 'e1', 1), row('c2', 'r', 'b.ts', 'e2', 2)]);
      const logs: string[] = [];
      const orig = console.error;
      console.error = (...a: unknown[]) => { logs.push(a.join(' ')); };
      try {
        await v.ensureScalarIndexes();
        const first = logs.filter((l) => /scalar index on language built in \d+ ms/.test(l));
        assert.equal(first.length, 1);
        await v.ensureScalarIndexes();
        assert.equal(logs.filter((l) => /scalar index on language built/.test(l)).length, 1, 'no rebuild, no second log line');
      } finally {
        console.error = orig;
      }
      const lancedb = await import('@lancedb/lancedb');
      const tbl = await (await lancedb.connect(join(dir, 'lancedb'))).openTable('chunks');
      const idx = (await tbl.listIndices()).find((i: { columns?: string[] }) => i.columns?.includes('language'));
      assert.ok(idx, 'language index exists');
      assert.equal(idx.indexType, 'Bitmap');
    });
  });
});

describe('loadProfilesByRepo', () => {
  it('keys by the blob folder even when profile.name differs', async (t) => {
    await withKbFixture(t, async (f) => {
      const blobs = f.storage().blobs as FsBlobStore;
      await blobs.putJson('dotty/profile.json', { name: '@acme/x', role: 'library' });
      await blobs.putJson('plain/profile.json', { name: 'plain', role: 'service' });
      mkdirSync(join(f.storage().basePath, 'noprofile'), { recursive: true });
      const m = await loadProfilesByRepo(f.project, f.config);
      assert.deepEqual([...m.keys()].sort(), ['dotty', 'plain']);
      assert.equal(m.get('dotty')!.name, '@acme/x');
    });
  });
});
