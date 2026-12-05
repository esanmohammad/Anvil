/**
 * nprobes calibration: the writer picks the IVF probe count from the recall@10
 * curve (vs an exact scan) on probe queries — the knee, capped at the fewest
 * probes reaching the target (nprobes-knee.test.ts covers the rule) — records
 * it in vector_index.json, and readers search with it. Queries far from the
 * data — as short texts are from code-chunk embeddings — need more probes
 * than queries drawn from the data, so a probe count fit to the latter
 * under-probes. New rows land in the existing partitions, so growth unlike
 * the training data is recalibrated before a retrain is due, never lowering
 * the count; a server start or a new method or probe-query set recalibrates
 * afresh. Real LanceDB; skips when the native binding can't load.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  calibrateNprobes, calibratedNprobes, calibrationKey, maintainVectorIndex, measureRecallAtK, readVectorIndexHealth, resolveStorage,
} from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk, KnowledgeConfig, RecallProbe } from '@esankhan3/anvil-knowledge-core';

const DIM = 16;
const N = 3000;
const CLUSTERS = 60;

let seed = 7;
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = (): number => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const centers = Array.from({ length: CLUSTERS }, () => Array.from({ length: DIM }, () => gauss() * 3));
const near = (c: number[]): number[] => c.map((v) => v + gauss());
/** A point well outside the data, in a random direction. */
const far = (): number[] => Array.from({ length: DIM }, () => gauss() * 12);

const rowsFrom = (prefix: string, n: number, around: number[][]): Array<CodeChunk & { embedding: number[] }> =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`, filePath: 'r/f.ts', repoName: 'r', project: 'p', startLine: 1, endLine: 2,
    content: `${prefix}${i}`, contextPrefix: '', contextualizedContent: `${prefix}${i}`, language: 'ts', entityType: 'function',
    entityName: `${prefix}${i}`, parentEntity: undefined, tokens: 3, imports: [], exports: [],
    embedding: near(around[i % around.length]),
  }));
const rows = () => rowsFrom('c', N, centers);
/** The knee maintainVectorIndex calibrates with. */
const KNEE = { minRecall: 0.9, gain: 0.02 };

const baseConfig: KnowledgeConfig = {
  embedding: { provider: 'openai', dimensions: DIM },
  chunking: { maxTokens: 500, contextEnrichment: 'structural' },
  retrieval: { maxChunks: 8, maxTokens: 12000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 }, reranker: 'none' },
  autoIndex: true,
};

async function withIndexedStore(
  t: { skip: (msg: string) => void },
  fn: (storage: ReturnType<typeof resolveStorage>) => Promise<void>,
): Promise<void> {
  try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb native binding unavailable'); return; }
  const base = join(tmpdir(), `kc-nprobes-${randomBytes(6).toString('hex')}`);
  mkdirSync(base, { recursive: true });
  try {
    const storage = resolveStorage('p', { ...baseConfig, storage: { blob: { backend: 'fs', basePath: base } } } as KnowledgeConfig);
    await storage.vectors.init({ healCorrupt: true });
    await storage.vectors.addChunks(rows(), { skipIndex: true });
    await fn(storage);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

describe('nprobes calibration', () => {
  it('returns the fewest probes reaching the target; far queries need more than in-data ones', async (t) => {
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const built = await v.ensureVectorIndex({ minRows: 100 });
      assert.equal(built.status, 'built');
      const parts = built.status === 'built' ? built.numPartitions : 0;
      const store = v as unknown as RecallProbe;
      const inData = Array.from({ length: 40 }, (_, i) => near(centers[(i * 7) % CLUSTERS]));
      const farQ = Array.from({ length: 40 }, far);

      const c = await calibrateNprobes(store, farQ, { k: 10, target: 0.95, maxNprobes: parts });
      assert.ok(c.recall >= 0.95, `recall ${c.recall} below target`);
      if (c.nprobes > 1) {
        const below = await calibrateNprobes(store, farQ, { k: 10, target: 0.95, maxNprobes: c.nprobes - 1 });
        assert.ok(below.recall < 0.95, `${c.nprobes - 1} probes already reach the target`);
      }
      const cIn = await calibrateNprobes(store, inData, { k: 10, target: 0.95, maxNprobes: parts });
      assert.ok(c.nprobes > cIn.nprobes, `far queries ${c.nprobes} vs in-data ${cIn.nprobes} probes`);
    });
  });

  it('maintainVectorIndex records the calibrated probes, reason and curve at training; readers search with them', async (t) => {
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const farQ = Array.from({ length: 40 }, far);
      let calls = 0;
      const probes = async () => { calls++; return farQ; };
      const opts = { log: () => {}, minRows: 100, probes };

      const first = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N });
      assert.ok(first?.nprobes && first.nprobes > 0, 'nprobes recorded');
      const recall = first?.calibratedRecall ?? 0;
      assert.ok(recall >= KNEE.minRecall && (first?.calibrationReason !== 'target' || recall >= 0.95), `${first?.calibrationReason} at ${recall}`);
      assert.equal(first?.calibrationQueries, 40);
      assert.equal(first?.calibrationKey, 'knee-v1:sampled');
      assert.equal(first?.calibrationCurve?.find((p) => p.nprobes === first.nprobes)?.recall, recall);
      assert.equal(calls, 1);

      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0 });
      assert.equal(calls, 1, 'no recalibration without a new training, growth, start or method');

      const health = await readVectorIndexHealth(storage.blobs);
      assert.equal(calibratedNprobes(health), first?.nprobes);
      v.setCalibratedNprobes(calibratedNprobes(health));
      const atCalibrated = await measureRecallAtK(v as unknown as RecallProbe, farQ, 10);
      v.setCalibratedNprobes(1);
      const atOne = await measureRecallAtK(v as unknown as RecallProbe, farQ, 10);
      assert.equal(atCalibrated.meanRecall, recall, 'readers get the calibrated recall');
      assert.ok(atCalibrated.meanRecall > atOne.meanRecall);
    });
  });

  it('recalibrates once rows since the last calibration reach 10% of the table, without retraining', async (t) => {
    seed = 101; // the vectors don't depend on which tests ran before
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      let calls = 0;
      const probes = async () => { calls++; return Array.from({ length: 20 }, far); };
      const opts = { log: () => {}, minRows: 100, probes };

      const first = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N });
      assert.equal(calls, 1);
      const small = N * 0.05;
      await v.addChunks(rowsFrom('g', small, centers), { skipIndex: true });
      const second = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: small });
      assert.equal(calls, 1, 'below 10%: no recalibration');
      assert.equal(second?.rowsAddedSinceCalibration, small);

      const more = N * 0.07; // 12% of the 1.12·N-row table since the calibration
      await v.addChunks(rowsFrom('h', more, centers), { skipIndex: true });
      const third = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: more });
      assert.equal(calls, 2, 'at 10%: recalibrated');
      assert.equal(third?.trainedAt, first?.trainedAt, 'no retrain');
      assert.equal(third?.rowsAddedSinceTrain, small + more);
      assert.equal(third?.rowsAddedSinceCalibration, 0);
    });
  });

  it('growth unlike the training data: recalibration restores the recall the fixed partitions lost', async (t) => {
    seed = 202;
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const opts = { log: () => {}, minRows: 100 };
      const inOld = Array.from({ length: 40 }, (_, i) => near(centers[i % CLUSTERS]));
      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N, probes: async () => inOld });

      // New repos: rows around clusters the index was not trained on, 0.9× the
      // table — below a retrain ratio of 1, so the partitions stay as they are.
      const fresh = Array.from({ length: CLUSTERS }, () => Array.from({ length: DIM }, () => gauss() * 3));
      const grow = N * 0.9;
      await v.addChunks(rowsFrom('n', grow, fresh), { skipIndex: true });
      const inNew = Array.from({ length: 40 }, (_, i) => near(fresh[i % CLUSTERS]));
      const probes = [...inOld, ...inNew];
      const store = v as unknown as RecallProbe;
      await v.optimizeIndexes(); // fold the new rows in, as a run without recalibration would
      const before = (await readVectorIndexHealth(storage.blobs))?.nprobes;
      v.setCalibratedNprobes(before);
      const stale = (await measureRecallAtK(store, inNew, 10)).meanRecall;

      const after = await maintainVectorIndex(v, storage.blobs, { ...opts, ratio: 1, rowsWritten: grow, probes: async () => probes });
      assert.equal(after?.rowsAddedSinceTrain, grow, 'no retrain');
      v.setCalibratedNprobes(after?.nprobes);
      // The knee's recall holds again over the probes the run sampled, old and new
      // rows alike; the stale count misses the target (0.91 here before #67). How much
      // the new rows gain varies with LanceDB's k-means, which differs across
      // platforms (0.60 → 0.90 on macOS, 0.82 → 0.91 on Linux CI), so no margin
      // is asserted, only that they don't lose.
      const overall = (await measureRecallAtK(store, probes, 10)).meanRecall;
      const fresh10 = (await measureRecallAtK(store, inNew, 10)).meanRecall;
      const trace = `new rows ${stale} → ${fresh10}, nprobes ${before} → ${after?.nprobes}`;
      assert.ok(overall >= KNEE.minRecall && overall === after?.calibratedRecall, `recall@10 over the probes ${overall} (${trace})`);
      assert.ok(fresh10 >= stale && after!.nprobes! >= before!, trace);
    });
  });

  it('a growth recalibration never lowers nprobes, even when the run\'s probes alone would fit fewer', async (t) => {
    seed = 303;
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const opts = { log: () => {}, minRows: 100 };
      const farQ = Array.from({ length: 40 }, far);
      const first = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N, probes: async () => farQ });
      const grow = N * 0.2;
      await v.addChunks(rowsFrom('m', grow, centers), { skipIndex: true });
      // This run's probes come from in-distribution rows, which need fewer probes.
      const inData = Array.from({ length: 40 }, (_, i) => near(centers[(i * 7) % CLUSTERS]));
      const alone = await calibrateNprobes(v as unknown as RecallProbe, inData, { k: 10, target: 0.95, knee: KNEE, maxNprobes: first!.numPartitions! });
      assert.ok(alone.nprobes < first!.nprobes!, `in-data probes alone fit ${alone.nprobes} < ${first!.nprobes}`);

      const after = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: grow, probes: async () => inData });
      assert.equal(after?.rowsAddedSinceCalibration, 0, 'recalibrated');
      assert.equal(after?.nprobes, first?.nprobes, 'kept the probes the earlier rows need');
    });
  });

  it('a failed growth recalibration is not retried before the next 10%', async (t) => {
    seed = 404;
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      let calls = 0;
      let fail = false;
      const probes = async () => {
        calls++;
        if (fail) throw new Error('embedding gateway rejected a probe');
        return Array.from({ length: 20 }, far);
      };
      const opts = { log: () => {}, minRows: 100, probes };
      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N });
      fail = true;
      const grow = N * 0.12;
      await v.addChunks(rowsFrom('f', grow, centers), { skipIndex: true });
      const failed = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: grow });
      assert.equal(calls, 2);
      assert.match(failed?.lastError ?? '', /calibration failed/);
      assert.equal(failed?.rowsAddedSinceCalibration, 0);

      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N * 0.05 });
      assert.equal(calls, 2, 'not retried before another 10%');
    });
  });

  it('a server start recalibrates (afresh on real queries, never lower on sampled ones); new probe queries afresh', async (t) => {
    seed = 505;
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const opts = { log: () => {}, minRows: 100 };
      const farQ = Array.from({ length: 40 }, far);
      const inData = Array.from({ length: 40 }, (_, i) => near(centers[(i * 7) % CLUSTERS]));
      let calls = 0;
      const probesOf = (q: number[][]) => async () => { calls++; return q; };
      const first = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N, probes: probesOf(farQ) });
      const alone = await calibrateNprobes(v as unknown as RecallProbe, inData, { k: 10, target: 0.95, knee: KNEE, maxNprobes: first!.numPartitions! });
      assert.ok(alone.nprobes < first!.nprobes!, `in-data probes alone fit ${alone.nprobes} < ${first!.nprobes}`);

      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(inData) });
      assert.equal(calls, 1, 'nothing due');
      const sampledStart = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(inData), freshCalibration: true });
      assert.equal(calls, 2, 'a server start recalibrates');
      assert.equal(sampledStart?.nprobes, first?.nprobes, 'sampled probes: never below the earlier count');

      const real = calibrationKey({ realQueriesHash: 'abc123' });
      const switched = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(inData), calibrationKey: real });
      assert.equal(calls, 3, 'new probe queries recalibrate');
      assert.equal(switched?.calibrationKey, real);
      assert.equal(switched?.nprobes, alone.nprobes, 'afresh: the earlier count is no floor');
      await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(farQ), calibrationKey: real });
      assert.equal(calls, 3, 'same probe queries, no growth: nothing due');

      const up = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(farQ), calibrationKey: real, freshCalibration: true });
      assert.equal(up?.nprobes, first?.nprobes);
      const down = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: probesOf(inData), calibrationKey: real, freshCalibration: true });
      assert.equal(calls, 5);
      assert.equal(down?.nprobes, alone.nprobes, 'real queries: a server start measures afresh');
    });
  });

  it('a count from before the knee method is not used by readers, and the next run recalibrates afresh', async (t) => {
    seed = 606;
    await withIndexedStore(t, async (storage) => {
      const v = storage.vectors;
      const opts = { log: () => {}, minRows: 100 };
      const inData = Array.from({ length: 40 }, (_, i) => near(centers[(i * 7) % CLUSTERS]));
      const first = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: N, probes: async () => inData });
      // As the fewest probes reaching 0.95 on sampled probes left it, higher.
      const legacy = { ...first!, nprobes: first!.numPartitions!, calibrationKey: undefined };
      await storage.blobs.putJson('vector_index.json', legacy);
      assert.equal(calibratedNprobes(legacy), undefined, 'readers fall back to the default');

      const again = await maintainVectorIndex(v, storage.blobs, { ...opts, rowsWritten: 0, probes: async () => inData });
      assert.equal(again?.calibrationKey, 'knee-v1:sampled');
      assert.equal(again?.nprobes, first?.nprobes, 'recalibrated, not held at the old count');
      assert.equal(calibratedNprobes(again), first?.nprobes);
    });
  });

  it('readers use only a count the current method measured', () => {
    const health = { rowsAddedSinceTrain: 0, checkedAt: '', nprobes: 474 };
    assert.equal(calibratedNprobes(health), undefined);
    assert.equal(calibratedNprobes({ ...health, calibrationKey: calibrationKey({}) }), 474);
    assert.equal(calibratedNprobes({ ...health, calibrationKey: calibrationKey({ realQueriesHash: 'abc123' }) }), 474);
    assert.equal(calibratedNprobes({ ...health, calibrationKey: 'other:sampled' }), undefined);
    assert.equal(calibratedNprobes(null), undefined);
    assert.equal(calibrationKey({}), 'knee-v1:sampled');
    assert.equal(calibrationKey({ realQueriesHash: 'abc123' }), 'knee-v1:real-abc123');
  });
});
