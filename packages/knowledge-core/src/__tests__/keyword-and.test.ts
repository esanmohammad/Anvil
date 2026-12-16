/**
 * Keyword search of one identifier (`search_exact limaMethod`): every part of
 * the identifier must be in the row. LanceDB 0.27.2 ignores the AND of the
 * contentSplit match on a table whose FTS index was built across several runs
 * (a leaked row holds only some of the parts), so fullTextSearch checks each
 * row itself. Rows are generated over several optimize runs, the oracle is a
 * plain scan.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { VectorStore, splitIdentifiers, wordKey } from '../vector-store.js';
import type { CodeChunk } from '../types.js';

const base = join(tmpdir(), `keyword-and-${randomBytes(5).toString('hex')}`);
after(() => rmSync(base, { recursive: true, force: true }));

describe('wordKey', () => {
  it('maps inflections of one word to one key and keeps different words apart', () => {
    for (const [a, b] of [['method', 'methods'], ['make', 'making'], ['entry', 'entries'], ['run', 'running'], ['user', 'users'], ['create', 'created'], ['id', 'ids'], ['class', 'classes']]) {
      assert.equal(wordKey(a), wordKey(b), `${a} ~ ${b}`);
    }
    for (const [a, b] of [['string', 'str'], ['data', 'database'], ['get', 'set'], ['index', 'indic'], ['lima', 'limb']]) {
      assert.notEqual(wordKey(a), wordKey(b), `${a} !~ ${b}`);
    }
  });
});

const WORDS = ['lima', 'Method', 'user', 'Get', 'Set', 'Order', 'Item', 'Id', 'Name', 'Count', 'Parse', 'Http', 'Response', 'Build', 'Query', 'Cache', 'Node', 'Path', 'Open', 'Close'];

function chunk(id: string, content: string): CodeChunk & { embedding: number[] } {
  return {
    id, filePath: `${id}.ts`, repoName: 'r', project: 'p', startLine: 1, endLine: 3,
    content, contextPrefix: '', contextualizedContent: content, language: 'typescript',
    entityType: 'function', entityName: id, tokens: 10, imports: [], exports: [],
    embedding: [1, 0, 0, 0],
  };
}

describe('keyword search of one identifier requires every part', () => {
  for (const seed of [3, 4, 5]) {
    it(`index built over 8 runs, seed ${seed}`, async (t) => {
      try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb unavailable'); return; }
      let state = seed;
      const rnd = (): number => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
      const word = (): string => WORDS[Math.floor(rnd() * WORDS.length)];
      const ident = (n = 2 + Math.floor(rnd() * 3)): string => Array.from({ length: n }, word).join('');
      const store = new VectorStore(join(base, `s${seed}`));
      await store.init();
      for (let run = 0; run < 8; run++) {
        const chunks = Array.from({ length: 250 }, (_, i) => {
          const content = `function ${ident()}() { return ${ident()}(${ident()}); } // ${ident()}`;
          const c = chunk(`c${run}-${i}`, content);
          return c;
        });
        await store.addChunks(chunks, { skipIndex: run > 0 });
        if (run === 0) await store.ensureFtsIndex(); else await store.optimizeIndexes();
      }
      // The oracle. A row is a hit for an identifier when its contentSplit (the parts of its compound
      // identifiers) holds every part of the query, or when it holds the identifier itself as a token of
      // its text (the other, unsplit column). `truth` is the first kind, the one the AND governs.
      const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const cols = (await store.rawTable().query().select(['id', 'contentSplit', 'contextualizedContent']).toArray()) as Array<{ id: string; contentSplit: string; contextualizedContent: string }>;
      const split = new Map<string, Set<string>>(cols.map((r) => [r.id, new Set(words(r.contentSplit))]));
      const text = new Map<string, Set<string>>(cols.map((r) => [r.id, new Set(words(r.contextualizedContent))]));
      let queries = 0;
      for (let q = 0; q < 80; q++) {
        const query = ident(2 + Math.floor(rnd() * 3));
        const parts = words(splitIdentifiers(query));
        const holdsParts = (id: string): boolean => parts.every((p) => split.get(id)!.has(p));
        const holdsToken = (id: string): boolean => words(query).every((p) => text.get(id)!.has(p));
        const truth = new Set([...split.keys()].filter(holdsParts));
        const got = await store.fullTextSearch(query, 50);
        assert.deepEqual(got.map((h) => h.chunk.id).filter((id) => !holdsParts(id) && !holdsToken(id)), [], `${query}: results hold every part`);
        if (truth.size <= 50) {
          const found = new Set(got.map((h) => h.chunk.id));
          assert.deepEqual([...truth].filter((id) => !found.has(id)), [], `${query}: no row with every part is missing`);
        }
        queries++;
      }
      assert.equal(queries, 80);
    });
  }
});

describe('keyword AND check: a failing per-part query', () => {
  it('keeps the candidates and still returns the original-column rows', async (t) => {
    try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb unavailable'); return; }
    const store = new VectorStore(join(base, 'throwing-part'));
    await store.init();
    await store.addChunks([chunk('both', 'limaMethod()'), chunk('lima-only', 'limaOrder()')]);
    await store.ensureFtsIndex();
    const exec = (store as any).executor;
    const run = exec.run.bind(exec);
    let thrown = 0;
    // The AND leaks (as on a multi-run index): the main match returns rows lacking a part.
    exec.run = async (q: any) => {
      if (q.kind === 'match' && q.column === 'contentSplit' && q.select.length === 2) { thrown++; throw new Error('part query failed'); }
      return run(q.kind === 'match' && q.column === 'contentSplit' ? { ...q, and: false } : q);
    };
    const got = await store.fullTextSearch('limaMethod', 10);
    assert.ok(thrown > 0, 'the per-part query ran and threw');
    assert.deepEqual(got.map((h) => h.chunk.id).sort(), ['both', 'lima-only']);
  });
});
