/**
 * P1d — IVF_PQ recall gate (ADR §5.5, O-4).
 *
 * The IVF_PQ index (P1c) trades exact recall for IO so an S3-backed query reads
 * only the probed partitions. This measures how much recall that costs:
 * recall@k = |approx_topk ∩ exact_topk| / k, averaged over a query set, where
 * the exact baseline is the SAME table's flat scan (`bypassVectorIndex`) — a
 * true apples-to-apples comparison, no parallel store. CI asserts the mean stays
 * above the SLO (≥ 0.98), so a regression that tanks recall (e.g. nprobes /
 * refineFactor not threaded, or numSubVectors misconfigured) fails the build.
 *
 * `rag-evaluator.ts` is intentionally NOT used here — it judges LLM *answer*
 * quality, a different axis. This is a pure vector-recall measurement.
 */

/** The two primitives the gate needs — structural, so it doesn't widen the
 *  VectorStorePort (the exact/bypass baseline is LanceDB-specific). */
export interface RecallProbe {
  vectorSearchIds(queryEmbedding: number[], k: number, nprobes?: number): Promise<string[]>;
  vectorSearchExactIds(queryEmbedding: number[], k: number): Promise<string[]>;
}

export interface RecallReport {
  k: number;
  queries: number;
  meanRecall: number;
  minRecall: number;
}

/** Mean (and worst-case) recall@k of the approximate index vs the exact flat
 *  baseline over `queries`. */
export async function measureRecallAtK(
  store: RecallProbe,
  queries: number[][],
  k: number,
): Promise<RecallReport> {
  let sum = 0;
  let min = 1;
  for (const q of queries) {
    const approx = new Set(await store.vectorSearchIds(q, k));
    const exact = await store.vectorSearchExactIds(q, k);
    const hit = exact.filter((id) => approx.has(id)).length;
    const recall = exact.length > 0 ? hit / exact.length : 1;
    sum += recall;
    if (recall < min) min = recall;
  }
  const n = queries.length;
  return { k, queries: n, meanRecall: n > 0 ? sum / n : 1, minRecall: n > 0 ? min : 1 };
}

/** Exact-baseline scans in flight at once. Each one reads the whole vector
 *  column, and scans that run together share those reads (the page cache)
 *  where one-by-one scans each pay for their own. The recall rounds stay one
 *  query at a time: they are CPU work, and the server shares the machine. */
const EXACT_SCAN_CONCURRENCY = 4;
/** Recall is a mean of per-query fractions, so a recall exactly at a
 *  threshold can come out a rounding error below it. */
const EPS = 1e-9;

/** The probe count `calibrateNprobes` chose, why, and the curve it measured. */
export interface NprobesCalibration {
  nprobes: number;
  recall: number;
  /** `knee`: doubling the probes would add less than the knee gain;
   *  `target`: the fewest probes reaching the target recall; `floor`: held at
   *  `minNprobes`; `max`: every partition, the target being out of reach
   *  (IVF_PQ quantization loss). */
  reason: 'knee' | 'target' | 'floor' | 'max';
  /** Mean recall@k and milliseconds per query at each probe count measured,
   *  in ascending order of probes. */
  curve: Array<{ nprobes: number; recall: number; ms: number }>;
}

/**
 * The IVF probe count for `queries`, from their recall curve (mean recall@k
 * against an exact scan). Walks up a ladder of probe counts — 1, then ×√2 a
 * step up to `maxNprobes`, plus `minNprobes` — and stops at the first of:
 * - the knee (with `knee`): a count whose recall is at least `knee.minRecall`
 *   and where doubling the probes adds less than `knee.gain`;
 * - the target: the fewest probes whose recall reaches `target`, bisected
 *   within the last step;
 * - `maxNprobes`, when neither comes (quantization loss).
 * Never returns fewer than `minNprobes` (default 1). Without `knee` the
 * answer is the fewest probes reaching `target`. A query's recall never falls
 * as probes rise (more partitions, a superset of candidates), so walking up
 * is sound, and cheap: low counts cost little, and nothing is measured past
 * one doubling above the answer. `alsoMeasure` adds counts to the curve only
 * (a pinned value, to show its recall).
 */
export async function calibrateNprobes(
  store: RecallProbe,
  queries: number[][],
  opts: {
    k: number;
    target: number;
    maxNprobes: number;
    minNprobes?: number;
    knee?: { minRecall: number; gain: number };
    alsoMeasure?: number[];
  },
): Promise<NprobesCalibration> {
  const max = Math.max(1, opts.maxNprobes);
  const floor = Math.max(1, Math.min(opts.minNprobes ?? 1, max));
  const exact = await mapConcurrent(queries, EXACT_SCAN_CONCURRENCY, (q) => store.vectorSearchExactIds(q, opts.k));
  const measured = new Map<number, { recall: number; ms: number }>();
  const recallAt = async (nprobes: number): Promise<number> => {
    const known = measured.get(nprobes);
    if (known) return known.recall;
    const started = Date.now();
    let sum = 0;
    for (let i = 0; i < queries.length; i++) {
      const approx = new Set(await store.vectorSearchIds(queries[i], opts.k, nprobes));
      sum += exact[i].length > 0 ? exact[i].filter((id) => approx.has(id)).length / exact[i].length : 1;
    }
    const recall = queries.length > 0 ? sum / queries.length : 1;
    measured.set(nprobes, { recall, ms: queries.length > 0 ? (Date.now() - started) / queries.length : 0 });
    return recall;
  };

  const ladder = new Set([floor, max]);
  for (let p = 1; p < max; p = Math.max(p + 1, Math.ceil(p * Math.SQRT2))) ladder.add(p);
  const steps = [...ladder].sort((a, b) => a - b);

  let pick: { nprobes: number; reason: NprobesCalibration['reason'] } = { nprobes: max, reason: 'max' };
  for (let j = 0; j < steps.length; j++) {
    const p = steps[j];
    const recall = await recallAt(p);
    if (opts.knee) {
      // The step at or below half of p is measured by now, so knees come up
      // in ascending order; the gain is scaled to an exact doubling.
      let i = j - 1;
      while (i >= 0 && steps[i] > p / 2) i--;
      const q = steps[i];
      if (i >= 0 && measured.get(q)!.recall >= opts.knee.minRecall - EPS
        && (recall - measured.get(q)!.recall) / Math.log2(p / q) < opts.knee.gain - EPS) {
        pick = { nprobes: q, reason: 'knee' };
        break;
      }
    }
    if (recall >= opts.target - EPS) {
      if (p <= floor) {
        pick = { nprobes: floor, reason: floor > 1 ? 'floor' : 'target' };
        break;
      }
      // The fewest probes reaching the target lie above the previous step,
      // which missed it (the floor is a step, so this stays above it).
      let lo = steps[j - 1] + 1;
      let hi = p;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (await recallAt(mid) >= opts.target - EPS) hi = mid;
        else lo = mid + 1;
      }
      pick = { nprobes: hi, reason: 'target' };
      break;
    }
  }
  if (pick.nprobes < floor) pick = { nprobes: floor, reason: 'floor' };
  const recall = await recallAt(pick.nprobes);
  for (const p of opts.alsoMeasure ?? []) if (p >= 1 && p <= max) await recallAt(p);
  const curve = [...measured].sort(([a], [b]) => a - b).map(([nprobes, m]) => ({ nprobes, ...m }));
  return { nprobes: pick.nprobes, recall, reason: pick.reason, curve };
}

/** `fn` over `items`, at most `limit` at a time; results in input order. */
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}
