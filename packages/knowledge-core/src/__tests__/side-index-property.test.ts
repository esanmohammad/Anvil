/**
 * The zero-stale requirement as property
 * tests over random add, change, delete, rename, copy, revert, repo, run,
 * fold-in, crash, restart and reader-capture histories, plus the mutation
 * check (five planted bugs, each caught within 50 seeds).
 *
 * SIDE_SEED=<n> replays one seed; SIDE_SEEDS / SIDE_STEPS set the volume
 * (default 300 × 80); SIDE_TEST_MUTANT=<n> runs the main property with bug n
 * planted (it must then fail); SIDE_IMPL=reference|indexer picks the system.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chosenFactory, envInt, envMutant, formatFailure, MUTANTS, runHistory, runSeeds, seedList } from './_side-model.js';

const { name, factory } = chosenFactory();
const STEPS = envInt('SIDE_STEPS', 80);
/** The indexer system shares process state (env, caches): one seed at a time. */
const WIDTH = name === 'indexer' ? 1 : undefined;

async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}

describe(`side index: zero stale over random histories (system ${name})`, () => {
  it('every published generation satisfies I(G) and every read returns only rows of T(G)', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const mutant = envMutant();
    const seeds = seedList(envInt('SIDE_SEEDS', 300), 'zero stale');
    const t0 = Date.now();
    const results = await runSeeds(seeds, (seed) => runHistory({ seed, steps: STEPS, factory, mutant }), WIDTH);
    if (results[0]?.violation) assert.fail(formatFailure(results[0], mutant));
    const runs = results.reduce((n, r) => n + r.runs, 0);
    console.error(`[zero stale] ${results.length} seeds × ${STEPS} steps, ${runs} runs, ${((Date.now() - t0) / 1000).toFixed(1)} s wall`);
  });
});

describe(`side index: mutation check, tests of the test (system ${name})`, () => {
  for (const n of Object.keys(MUTANTS).map(Number)) {
    it(`mutant ${n} (${MUTANTS[n]}) is caught within 50 seeds`, async (t) => {
      if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
      if (envMutant() !== 0) { t.skip('SIDE_TEST_MUTANT is set: the main property is the check'); return; }
      if (process.env.SIDE_SKIP_MUTANTS === '1') { t.skip('SIDE_SKIP_MUTANTS=1: another batch runs the mutation check'); return; }
      const seeds = seedList(50, `mutant ${n}`);
      const results = await runSeeds(seeds, (seed) => runHistory({ seed, steps: STEPS, factory, mutant: n }), WIDTH);
      const caught = results[0]?.violation ? results[0] : undefined;
      if (caught) {
        console.error(`[mutant ${n}] caught by seed ${caught.seed} at step ${caught.step}: ${caught.violation!.split('\n')[0]}`);
        return;
      }
      assert.fail(`mutant ${n} (${MUTANTS[n]}) survived 50 seeds: the harness misses this bug`);
    });
  }
});
