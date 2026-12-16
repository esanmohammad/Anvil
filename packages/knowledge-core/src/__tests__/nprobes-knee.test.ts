/**
 * calibrateNprobes picks the probe count from the recall curve: it walks up
 * from 1 probe and stops at the knee (recall at least 0.90 and doubling the
 * probes adds less than 2 points), else at the fewest probes reaching the
 * target, else at every partition; never below the floor. A fake store gives
 * each probe count an exact recall, so every rule is checked on a known curve;
 * the real-LanceDB cases are in nprobes-calibration.test.ts.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calibrateNprobes } from '@esankhan3/anvil-knowledge-core';
import type { RecallProbe } from '@esankhan3/anvil-knowledge-core';

const K = 100; // 100 neighbours, so recall moves in steps of 0.01
const KNEE = { minRecall: 0.9, gain: 0.02 };
const base = { k: K, target: 0.95, maxNprobes: 1373 };
const queries = Array.from({ length: 8 }, (_, i) => [i]);
/** A calibration's choice, its recall rounded to the curve's 0.01 steps. */
const pick = (c: { nprobes: number; recall: number; reason: string }) =>
  ({ nprobes: c.nprobes, recall: Math.round(c.recall * 100) / 100, reason: c.reason });

/** A store whose approximate search finds `hits(nprobes)` of each query's
 *  exact top K; counts exact scans (and how many ran at once) and the probe
 *  counts searched. */
function curveStore(hits: (nprobes: number) => number) {
  const calls = { exact: 0, inFlight: 0, maxInFlight: 0, probed: [] as number[] };
  const ids = (q: number[], n: number) => Array.from({ length: n }, (_, i) => `q${q[0]}-${i}`);
  const store: RecallProbe = {
    async vectorSearchExactIds(q, k) {
      calls.exact++;
      calls.maxInFlight = Math.max(calls.maxInFlight, ++calls.inFlight);
      await new Promise((r) => setTimeout(r, 5));
      calls.inFlight--;
      return ids(q, k);
    },
    async vectorSearchIds(q, k, nprobes = 1) {
      calls.probed.push(nprobes);
      const h = Math.min(k, hits(nprobes));
      return [...ids(q, h), ...Array.from({ length: k - h }, (_, i) => `miss-${i}`)];
    },
  };
  return { store, calls };
}

/** Hits at the largest breakpoint at or below the probe count. */
const steps = (points: Array<[number, number]>, below: number) => (p: number): number =>
  points.reduce((h, [at, v]) => (p >= at ? v : h), below);

/** Recall@10 measured on a large index (about 2M rows, 1,373 partitions) with 16
 *  sample queries at these probe counts: it flattens at 150. */
const LARGE_CURVE = steps([[20, 74], [40, 80], [70, 90], [100, 93], [150, 96], [200, 96], [300, 96], [474, 97], [1373, 100]], 60);

describe('calibrateNprobes: knee of the recall curve', () => {
  it('on a measured large-index curve, picks 150 probes, where recall stops rising', async () => {
    const { store } = curveStore(LARGE_CURVE);
    const c = await calibrateNprobes(store, queries, { ...base, knee: KNEE });
    assert.deepEqual(pick(c), { nprobes: 150, recall: 0.96, reason: 'target' });
  });

  it('stops at the knee below the target: doubling the probes would add under 2 points', async () => {
    const { store, calls } = curveStore(steps([[73, 90], [148, 93]], 50));
    const c = await calibrateNprobes(store, queries, { ...base, knee: KNEE });
    assert.deepEqual(pick(c), { nprobes: 148, recall: 0.93, reason: 'knee' });
    // 73 → 148 and 104 → 210 still gain 3 points; 148 → 297 gains none.
    assert.equal(Math.max(...calls.probed), 297, 'nothing measured past one doubling above the answer');
  });

  it('a curve that keeps rising stops at the fewest probes reaching the target, with or without the knee', async () => {
    const hits = (p: number) => Math.min(K, 50 + Math.floor(10 * Math.log2(p))); // +10 points per doubling
    const fewest = Array.from({ length: 1373 }, (_, i) => i + 1).find((p) => hits(p) >= 95);
    for (const knee of [undefined, KNEE]) {
      const c = await calibrateNprobes(curveStore(hits).store, queries, { ...base, knee });
      assert.deepEqual({ nprobes: c.nprobes, reason: c.reason }, { nprobes: fewest, reason: 'target' });
    }
  });

  it('a flat stretch below 0.90 recall is not a knee', async () => {
    const c = await calibrateNprobes(curveStore(steps([[64, 97]], 60)).store, queries, { ...base, knee: KNEE });
    assert.deepEqual({ nprobes: c.nprobes, reason: c.reason }, { nprobes: 64, reason: 'target' });
  });

  it('every partition when the target is out of reach and recall keeps rising', async () => {
    const hits = (p: number) => 40 + Math.floor(4 * Math.log2(p)); // 81 at 1,373
    const c = await calibrateNprobes(curveStore(hits).store, queries, { ...base, knee: KNEE });
    assert.deepEqual(pick(c), { nprobes: 1373, recall: 0.81, reason: 'max' });
  });

  it('never goes below minNprobes', async () => {
    const knee = await calibrateNprobes(curveStore(steps([[73, 90], [148, 93]], 50)).store, queries, { ...base, knee: KNEE, minNprobes: 300 });
    assert.deepEqual(pick(knee), { nprobes: 300, recall: 0.93, reason: 'floor' });
    const target = await calibrateNprobes(curveStore(LARGE_CURVE).store, queries, { ...base, knee: KNEE, minNprobes: 474 });
    assert.deepEqual(pick(target), { nprobes: 474, recall: 0.97, reason: 'floor' });
  });

  it('records the curve, ascending, with alsoMeasure counts that do not change the choice', async () => {
    const c = await calibrateNprobes(curveStore(LARGE_CURVE).store, queries, { ...base, knee: KNEE, alsoMeasure: [40, 5000] });
    assert.equal(c.nprobes, 150);
    const at = new Map(c.curve.map((p) => [p.nprobes, Math.round(p.recall * 100) / 100]));
    assert.equal(at.get(40), 0.8, 'the pinned count is measured');
    assert.equal(at.has(5000), false, 'a count above the partitions is not');
    assert.equal(at.get(150), 0.96);
    assert.deepEqual(c.curve.map((p) => p.nprobes), [...c.curve.map((p) => p.nprobes)].sort((a, b) => a - b));
    assert.ok(c.curve.every((p) => p.ms >= 0));
  });

  it('runs each query\'s exact scan once, one at a time', async () => {
    const { store, calls } = curveStore(LARGE_CURVE);
    await calibrateNprobes(store, queries, { ...base, knee: KNEE });
    assert.equal(calls.exact, queries.length);
    assert.equal(calls.maxInFlight, 1, 'parallel full scans starve live searches of disk and CPU');
  });
});
