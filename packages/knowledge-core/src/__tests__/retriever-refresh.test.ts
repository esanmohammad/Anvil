/**
 * A newer index never makes a search wait for a rebuild: the cached retriever
 * keeps serving while its replacement builds in the background, and the
 * replacement takes over once it is ready. That covers both the freshness
 * check on a search (an index cycle bumped `index_generation`) and an explicit
 * refreshRetriever (a cluster worker's warm-up after an index run).
 *
 * The freshness check runs at most once per CODE_SEARCH_RETRIEVER_TTL_MS, read
 * at load, so the package is imported after setting it.
 *
 * Skips when the LanceDB native binding is unavailable.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { KnowledgeConfig, CodeChunk, HybridRetriever } from '@esankhan3/anvil-knowledge-core';

process.env.CODE_SEARCH_RETRIEVER_TTL_MS = '1';
const kc = await import('@esankhan3/anvil-knowledge-core');

const DIM = 8;
const config: KnowledgeConfig = {
  embedding: { provider: 'openai', dimensions: DIM },
  chunking: { maxTokens: 500, contextEnrichment: 'structural' },
  retrieval: { maxChunks: 8, maxTokens: 12000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 }, reranker: 'none' },
  autoIndex: true,
};

function chunk(id: string, emb: number[]): CodeChunk & { embedding: number[] } {
  return {
    id, filePath: 'r/f.ts', repoName: 'r', project: 'p', startLine: 1, endLine: 2,
    content: id, contextPrefix: '', contextualizedContent: id, language: 'ts',
    entityType: 'function', entityName: id, tokens: 3, imports: [], exports: [], embedding: emb,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

/** The cached retriever once it differs from `old`. */
async function nextRetriever(old: HybridRetriever): Promise<HybridRetriever> {
  for (let i = 0; i < 400; i++) {
    const r = await kc.getRetriever('p', config);
    if (r !== old) return r;
    await tick();
  }
  throw new Error('the replacement retriever never took over');
}

describe('retriever refresh: searches keep the old retriever while a new one builds', () => {
  it('after an index cycle, and on an explicit refresh', async (t) => {
    try {
      await import('@lancedb/lancedb');
    } catch {
      t.skip('lancedb native binding unavailable on this platform');
      return;
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'kc-retrefresh-'));
    process.env.CODE_SEARCH_DATA_DIR = dataDir; // getKnowledgeBasePath('p') → dataDir/p
    try {
      const base = join(dataDir, 'p');
      mkdirSync(base, { recursive: true });
      const vs = new kc.VectorStore(join(base, 'lancedb'));
      await vs.init({ healCorrupt: true });
      const e = new Array(DIM).fill(0); e[0] = 1;
      await vs.upsertChunks([chunk('a', e)]);
      const blobs = kc.getBlobStore('p');
      await blobs.putJson('index_generation', { generation: 1 });

      const r1 = await kc.getRetriever('p', config);
      await tick();
      assert.strictEqual(await kc.getRetriever('p', config), r1, 'an unchanged index keeps the cached retriever');

      // An index cycle bumps the generation: the search right after it is
      // answered by the cached retriever, not held for a rebuild.
      await blobs.putJson('index_generation', { generation: 2 });
      await tick();
      assert.strictEqual(await kc.getRetriever('p', config), r1, 'a newer index does not make the search wait');
      const r2 = await nextRetriever(r1);
      await tick();
      assert.strictEqual(await kc.getRetriever('p', config), r2, 'the replacement serves from then on');

      // An explicit refresh (a worker's warm-up) does the same, and resolves
      // once the replacement serves.
      const refreshed = kc.refreshRetriever('p', config);
      assert.strictEqual(await kc.getRetriever('p', config), r2, 'searches keep the old retriever during a refresh');
      await refreshed;
      assert.notStrictEqual(await kc.getRetriever('p', config), r2, 'a refresh resolves once the new retriever serves');
    } finally {
      await kc.invalidateRetriever();
      delete process.env.CODE_SEARCH_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
