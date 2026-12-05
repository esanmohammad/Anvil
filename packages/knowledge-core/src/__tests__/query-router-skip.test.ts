/**
 * With auto repo-routing off (the default), building a retriever does not
 * build the query router: the retriever never consults it, and building it
 * parses profile_embeddings.json (tens of MB at org scale) synchronously on
 * every retriever swap, blocking the worker.
 *
 * AUTO_ROUTE_REPOS is read at load, so the package is imported after
 * clearing CODE_SEARCH_AUTO_ROUTE.
 *
 * Skips when the LanceDB native binding is unavailable.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';

delete process.env.CODE_SEARCH_AUTO_ROUTE;
const kc = await import('@esankhan3/anvil-knowledge-core');

const config: KnowledgeConfig = {
  embedding: { provider: 'openai', dimensions: 8 },
  chunking: { maxTokens: 500, contextEnrichment: 'structural' },
  retrieval: { maxChunks: 8, maxTokens: 12000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 }, reranker: 'none' },
  autoIndex: true,
};

describe('query router with auto-routing off', () => {
  it('is not built with the retriever', async (t) => {
    try {
      await import('@lancedb/lancedb');
    } catch {
      t.skip('lancedb native binding unavailable on this platform');
      return;
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'kc-routerskip-'));
    process.env.CODE_SEARCH_DATA_DIR = dataDir; // getKnowledgeBasePath('p') → dataDir/p
    const logged: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
    try {
      // A profiled repo with its embedding already cached: the router would
      // build from these without calling the embedder.
      const base = join(dataDir, 'p');
      mkdirSync(join(base, 'r'), { recursive: true });
      writeFileSync(join(base, 'r', 'profile.json'), JSON.stringify({ name: 'r', role: 'service' }));
      writeFileSync(join(base, 'profile_embeddings.json'),
        JSON.stringify([{ repoName: 'r', embedding: new Array(8).fill(0.1), textUsed: 'r' }]));
      const vs = new kc.VectorStore(join(base, 'lancedb'));
      await vs.init({ healCorrupt: true });

      await kc.getRetriever('p', config);
      assert.deepStrictEqual(logged.filter((l) => l.includes('Query router ready')), []);
    } finally {
      console.error = error;
      await kc.invalidateRetriever();
      delete process.env.CODE_SEARCH_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
