/**
 * Index instrumentation: every stage of an index run logs a
 * `memory: <step>` line, each generation bump is logged, the optimize rewrite
 * is measured from the dataset files, and a run ends with one summary line.
 * Real buildKB + embedChunks over temp git repos with a local embedding stub
 * and a real LanceDB table; the vector-index stages run on a direct store.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { indexFromPath, maintainVectorIndex, resolveStorage } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk, KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';
import { formatOptimizeStats, optimizeStats, VectorStore } from '../vector-store.js';
import { fn, withKbFixture } from './kb-fixture.js';

const hasStep = (lines: string[], step: string): boolean =>
  lines.some((l) => l.startsWith(`memory: ${step} `) && /\d+\.\ds, rss [\d.]+ → [\d.]+ GB, peak [\d.]+ GB$/.test(l));
const SUMMARY = /^index run (\S+): \d+\.\ds; changed repos (\d+); rows written (\d+), deleted (\d+); optimize (yes|no); rewrote \d+\.\d{3} GB; generation bumps (\d+)$/;
const summaryOf = (lines: string[]) => {
  const hits = lines.filter((l) => l.startsWith('index run '));
  assert.equal(hits.length, 1, `one summary line, got ${hits.length}`);
  const m = SUMMARY.exec(hits[0]);
  assert.ok(m, `summary line shape: ${hits[0]}`);
  return { changed: +m[2], written: +m[3], deleted: +m[4], optimize: m[5], bumps: +m[6] };
};

describe('index run instrumentation', () => {
  it('logs every stage, the generation bumps, the optimize rewrite and one summary per run', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('alpha', { 'a.ts': fn('alphaOne') + fn('alphaTwo') });
      f.repo('beta', { 'b.ts': fn('betaOne') + fn('betaTwo') });
      const run = async (): Promise<string[]> => {
        const lines: string[] = [];
        await indexFromPath(f.project, f.ws, { config: f.config, onProgress: (l) => lines.push(l) });
        return lines;
      };

      const first = await run();
      for (const step of [
        'discover', 'repo checks', 'graph update (open)', 'chunk and AST', 'save chunks', 'cross-repo edges',
        'service mesh', 'graph update (persist system graph)', 'embed', 'delete stale rows', 'full-text index',
        'scalar indexes', 'optimize (fold appends into every index, compact, prune)',
      ]) assert.ok(hasStep(first, step), `stage line for "${step}" in:\n${first.filter((l) => l.startsWith('memory:')).join('\n')}`);
      assert.ok(first.includes('index generation bumped (buildKB)'));
      assert.ok(first.includes('index generation bumped (embed)'));
      assert.ok(first.some((l) => /^optimize rewrote \d+ files, [\d.]+ GB of [\d.]+ \([\d.]+%\); vector index files [\d.]+ GB/.test(l)), 'optimize rewrite line');
      const s1 = summaryOf(first);
      assert.equal(s1.changed, 2);
      assert.ok(s1.written > 0);
      assert.equal(s1.optimize, 'yes');
      assert.equal(s1.bumps, 2);

      // No change: buildKB returns early (no bump), embedChunks bumps once, nothing optimized.
      const idle = await run();
      const s2 = summaryOf(idle);
      assert.deepEqual(s2, { changed: 0, written: 0, deleted: 0, optimize: 'no', bumps: 1 });
      assert.ok(idle.includes('index generation bumped (embed, nothing new)'));
      assert.ok(hasStep(idle, 'delete stale rows') && hasStep(idle, 'scalar indexes'));

      // One changed repo: two bumps, rows written and deleted, optimize ran.
      f.write('beta', 'b.ts', fn('betaOne') + fn('betaThree'));
      f.commit('beta');
      const s3 = summaryOf(await run());
      assert.equal(s3.changed, 1);
      assert.ok(s3.written > 0);
      assert.equal(s3.optimize, 'yes');
      assert.equal(s3.bumps, 2);
    });
  });

  it('logs vector index build, optimize and nprobes calibration with the rewrite measured from files', async (t) => {
    try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb native binding unavailable'); return; }
    const base = join(tmpdir(), `kc-instr-${randomBytes(6).toString('hex')}`);
    mkdirSync(base, { recursive: true });
    try {
      const config = {
        embedding: { provider: 'openai', dimensions: 8 },
        chunking: { maxTokens: 500, contextEnrichment: 'structural' },
        retrieval: { maxChunks: 8, maxTokens: 12000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 }, reranker: 'none' },
        autoIndex: true,
        storage: { blob: { backend: 'fs', basePath: base } },
      } as KnowledgeConfig;
      const storage = resolveStorage('p', config);
      const store = storage.vectors as VectorStore;
      await store.init({ healCorrupt: true });
      let seed = 3;
      const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      const rows = (prefix: string, n: number): Array<CodeChunk & { embedding: number[] }> => Array.from({ length: n }, (_, i) => ({
        id: `${prefix}${i}`, filePath: 'r/f.ts', repoName: 'r', project: 'p', startLine: 1, endLine: 2,
        content: `${prefix}${i} word${i}`, contextPrefix: '', contextualizedContent: `${prefix}${i} word${i}`, language: 'ts', entityType: 'function',
        entityName: `${prefix}${i}`, parentEntity: undefined, tokens: 3, imports: [], exports: [],
        embedding: Array.from({ length: 8 }, rnd),
      }));
      await store.addChunks(rows('a', 400), { skipIndex: true });
      await store.ensureFtsIndex();
      await store.ensureScalarIndexes();

      const lines: string[] = [];
      const log = (m: string): void => { lines.push(m); };
      store.logger = log;
      const probes = async (): Promise<number[][]> => Array.from({ length: 20 }, () => Array.from({ length: 8 }, rnd));
      await maintainVectorIndex(store, storage.blobs, { rowsWritten: 400, probes, minRows: 100, log });
      assert.ok(hasStep(lines, 'vector index build'), lines.join('\n'));
      assert.ok(hasStep(lines, 'optimize (fold appends into every index, compact, prune)'));
      assert.ok(hasStep(lines, 'nprobes calibration'));
      const line = lines.find((l) => l.startsWith('optimize rewrote '));
      assert.ok(line, 'optimize rewrite line');
      const files = await store.datasetFiles();
      assert.ok(files && files.size > 0);
      assert.ok([...files.keys()].some((p) => p.startsWith('_indices/') && p.endsWith('/auxiliary.idx')), 'IVF index file present');
      assert.ok(store.lastOptimize && store.lastOptimize.vectorIndexBytes > 0, 'vector index bytes found');
      assert.ok(store.lastOptimize.totalBytes === [...files.values()].reduce((a, b) => a + b, 0));

      // An append plus optimize rewrites files; the stats are exactly after-minus-before.
      await store.addChunks(rows('b', 50), { skipIndex: true });
      const before = (await store.datasetFiles())!;
      await store.optimizeIndexes();
      const after = (await store.datasetFiles())!;
      const expected = [...after.keys()].filter((p) => !before.has(p));
      assert.ok(expected.length > 0, 'optimize wrote new files');
      assert.equal(store.lastOptimize!.rewroteFiles, expected.length);
      assert.equal(store.lastOptimize!.rewroteBytes, expected.reduce((a, p) => a + after.get(p)!, 0));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('optimizeStats counts files present after and absent before, and the vector index share', () => {
    const before = new Map([['data/1.lance', 100], ['_indices/v1/auxiliary.idx', 400], ['_indices/v1/index.idx', 100], ['_indices/f1/inverted.lance', 50]]);
    const after = new Map([['data/1.lance', 100], ['data/2.lance', 30], ['_indices/v2/auxiliary.idx', 420], ['_indices/v2/index.idx', 110], ['_indices/f2/inverted.lance', 60]]);
    const s = optimizeStats(before, after);
    assert.deepEqual(s, { rewroteFiles: 4, rewroteBytes: 620, totalBytes: 720, vectorIndexBytes: 530, rewroteVectorIndexBytes: 530 });
    assert.equal(
      formatOptimizeStats({ rewroteFiles: 3, rewroteBytes: 1024 ** 3, totalBytes: 4 * 1024 ** 3, vectorIndexBytes: 2 * 1024 ** 3, rewroteVectorIndexBytes: 1024 ** 3 }),
      'optimize rewrote 3 files, 1.000 GB of 4.000 (25.0%); vector index files 2.000 GB; vector index rewritten 1.000 GB',
    );
    assert.deepEqual(optimizeStats(after, after), { rewroteFiles: 0, rewroteBytes: 0, totalBytes: 720, vectorIndexBytes: 530, rewroteVectorIndexBytes: 0 });
  });

  it('datasetFiles is null for a non-local store', async () => {
    assert.equal(await new VectorStore('s3://bucket/prefix').datasetFiles(), null);
  });
});
