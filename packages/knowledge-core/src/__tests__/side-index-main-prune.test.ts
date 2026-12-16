/**
 * A fold-in leaves at most one extra
 * copy of main. The pre-fold main version is pinned by the fold's manifest
 * (`prev`) and its `recent` entry for 1 h + measured run time M; the cutoff of
 * the version cleanup (unchanged) only reaches it later, about publish +
 * 2 x (1 h + M). The fold's manifest therefore records the pre-fold version
 * (`mainPruneVersion`) and the debt (`mainPruneAfter`) stays until that
 * version is gone: each publishing run past `mainPruneAfter` retries, and skips
 * the main optimize while the cutoff cannot reach the version yet.
 *
 * Time is simulated, because real Lance timestamps are seconds apart here: Date
 * is moved on (node:test mock timers), a version created while it is moved on
 * by X is reported by listVersions X later, and a cutoff handed to
 * Table.optimize is mapped back to the real timestamps (and corrected for the
 * age LanceDB computes with the mocked clock), so the versions age by X.
 */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readSideManifest } from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '@esankhan3/anvil-knowledge-core';
import { resolveVectorTarget } from '../storage/resolve.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const H = 3_600_000;
const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000', CODE_SEARCH_LANCE_RETENTION_HOURS: '0.0000001' };

async function withTable<T>(f: KbFixture, body: (tbl: any, db: any) => Promise<T>): Promise<T> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const tbl = await db.openTable('chunks');
  try { return await body(tbl, db); } finally { tbl.close(); db.close(); }
}

const mainVersions = (f: KbFixture): Promise<number[]> =>
  withTable(f, async (tbl) => (await tbl.listVersions()).map((v: { version: number }) => v.version));

const realNow = (): number => performance.timeOrigin + performance.now();

/** The simulated clock: see the header. `calls` records every optimize with a cleanup cutoff. */
async function simulatedClock(f: KbFixture): Promise<{
  calls: Array<{ table: string; cutoff: Date }>;
  at: (elapsedMs: number, body: () => Promise<void>) => Promise<void>;
  restore: () => void;
}> {
  const proto = await withTable(f, async (tbl) => Object.getPrototypeOf(tbl));
  const realList = proto.listVersions;
  const realOptimize = proto.optimize;
  const sim = { x: 0, offsets: new Map<string, number>() };
  const calls: Array<{ table: string; cutoff: Date }> = [];
  const offsetOf = (tbl: { name: string }, version: number): number => {
    const k = `${tbl.name}@${version}`;
    if (!sim.offsets.has(k)) sim.offsets.set(k, sim.x);
    return sim.offsets.get(k)!;
  };
  proto.listVersions = async function (this: { name: string }) {
    const vs: Array<{ version: number; timestamp: Date }> = await realList.call(this);
    return vs.map((v) => ({ ...v, timestamp: new Date(new Date(v.timestamp).getTime() + offsetOf(this, v.version)) }));
  };
  proto.optimize = async function (this: { name: string }, opts?: { cleanupOlderThan?: Date }) {
    if (!opts?.cleanupOlderThan) return realOptimize.call(this, opts);
    calls.push({ table: this.name, cutoff: opts.cleanupOlderThan });
    const vs: Array<{ version: number; timestamp: Date }> = await realList.call(this);
    const kept = vs
      .map((v) => ({ real: new Date(v.timestamp).getTime(), sim: new Date(v.timestamp).getTime() + offsetOf(this, v.version) }))
      .filter((v) => v.sim >= opts.cleanupOlderThan!.getTime());
    const realCutoff = kept.length > 0 ? Math.min(...kept.map((v) => v.real)) - 1 : realNow() + 1000;
    return realOptimize.call(this, { ...opts, cleanupOlderThan: new Date(realCutoff + (Date.now() - realNow())) });
  };
  const prime = async (): Promise<void> => {
    for (const name of ['chunks', 'chunks_side']) {
      const t = resolveVectorTarget(f.project, f.config);
      const db = await (await import('@lancedb/lancedb')).connect(t.uri);
      const tbl = await db.openTable(name);
      try { await tbl.listVersions(); } finally { tbl.close(); db.close(); }
    }
  };
  await prime();
  return {
    calls,
    at: async (elapsedMs, body) => {
      await prime(); // every version so far was created at the previous elapsed time
      sim.x = elapsedMs;
      mock.timers.enable({ apis: ['Date'], now: realNow() + elapsedMs });
      try { await body(); } finally { mock.timers.reset(); await prime(); }
    },
    restore: () => { proto.listVersions = realList; proto.optimize = realOptimize; },
  };
}

function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return body().finally(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

const manifestOf = async (f: KbFixture): Promise<SideManifest> => (await readSideManifest(f.storage().blobs))!;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** G1 bootstrap, G2 side run, then fold-in F (G3). Returns the manifests. */
async function foldIn(f: KbFixture): Promise<{ g2: SideManifest; g3: SideManifest }> {
  f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta'), 'src/b.ts': fn('gamma') });
  f.repo('r1', { 'src/c.ts': fn('delta') });
  await f.index();
  f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
  f.git('r0', 'add', '-A'); f.commit('r0');
  await f.index();
  const g2 = await manifestOf(f);
  f.write('r0', 'src/b.ts', fn('gammaTwo'));
  f.commit('r0');
  await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
  const g3 = await manifestOf(f);
  assert.equal(g3.foldEpoch, g2.foldEpoch + 1, 'the third run is a fold-in');
  return { g2, g3 };
}

describe('side index: main is pruned once a fold-in\'s protection is over', () => {
  it('the debt stays until the pre-fold main version is gone; no main optimize before the cutoff reaches it', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const { g2, g3 } = await foldIn(f);
      const m0 = g2.main.version; // the pre-fold main version
      assert.equal(g3.prev!.main.version, m0);
      assert.equal(g3.mainPruneVersion, m0, 'the fold-in records the pre-fold main version');
      assert.ok(g3.mainPruneAfter, 'the fold-in records when its protection ends');
      const measured = Date.parse(g3.mainPruneAfter!) - Date.parse(g3.publishedAt) - H; // M
      assert.ok(measured >= 0);
      const E = H + measured; // 1 h + M
      assert.ok((await mainVersions(f)).includes(m0), 'the fold-in\'s own prune keeps the pre-fold version');

      // A reader holding the pre-fold snapshot.
      const lancedb = await import('@lancedb/lancedb');
      const db = await lancedb.connect(resolveVectorTarget(f.project, f.config).uri);
      const reader0 = await db.openTable('chunks');
      await reader0.checkout(m0);
      const rowsAtM0 = await reader0.countRows();
      assert.ok(rowsAtM0 > 0);

      const clock = await simulatedClock(f);
      const mainOptimizes = (): number => clock.calls.filter((c) => c.table === 'chunks').length;
      try {
        // R1: the first publishing run past mainPruneAfter. Every main version is still newer than
        // the cutoff (the fold's own versions pin publish - 1 h), so nothing to prune: no main optimize, debt kept.
        await clock.at(E + 60_000, async () => {
          f.write('r0', 'src/a.ts', fn('alphaThree') + fn('beta'));
          f.commit('r0');
          await f.index();
        });
        const g4 = await manifestOf(f);
        assert.equal(g4.generation, g3.generation + 1);
        assert.ok(g4.main.version > g3.main.version, 'R1 committed a main version (tombstones)');
        assert.equal(mainOptimizes(), 0, 'R1 does not optimize main: the cutoff cannot reach the pre-fold version yet');
        assert.ok(!f.log().some((l) => /pruning main/.test(l)), 'no prune attempt logged');
        assert.ok((await mainVersions(f)).includes(m0), 'the pre-fold version is still there');
        assert.equal(g4.mainPruneAfter, g3.mainPruneAfter, 'the debt is carried');
        assert.equal(g4.mainPruneVersion, m0);
        assert.equal(await reader0.countRows(), rowsAtM0, 'the reader of the pre-fold snapshot still reads');
        assert.ok((await f.search('alphaThree')).length > 0);

        // A restart: the debt is in the manifest, read fresh from the blob store.
        const reread = await manifestOf(f);
        assert.equal(reread.mainPruneVersion, m0);
        assert.equal(reread.mainPruneAfter, g3.mainPruneAfter);

        // R1b: later, still inside the second window: same.
        await clock.at(E + 30 * 60_000, async () => {
          f.write('r1', 'src/c.ts', fn('deltaTwo'));
          f.commit('r1');
          await f.index();
        });
        const g5 = await manifestOf(f);
        assert.equal(g5.generation, g4.generation + 1);
        assert.equal(mainOptimizes(), 0, 'still no main optimize');
        assert.equal(g5.mainPruneVersion, m0);
        assert.ok((await mainVersions(f)).includes(m0));

        // A reader of the snapshot the next run will hold as m.prev.
        const reader1 = await db.openTable('chunks');
        await reader1.checkout(g5.main.version);
        const rowsAtG5 = await reader1.countRows();

        // R2: publish + 2 x (1 h + M) + 15 min. The cutoff has reached the pre-fold version: pruned, debt paid.
        await clock.at(2 * E + 15 * 60_000, async () => {
          f.write('r0', 'src/b.ts', fn('gammaThree'));
          f.commit('r0');
          await f.index();
        });
        const g6 = await manifestOf(f);
        const after = await mainVersions(f);
        assert.ok(mainOptimizes() >= 1, 'R2 pruned main');
        assert.ok(!after.includes(m0), `the pre-fold main version ${m0} is gone (versions ${after.join(',')})`);
        assert.ok(after.includes(g6.main.version) && after.includes(g6.prev!.main.version), 'the published and previous main versions stay');
        assert.equal(g6.prev!.main.version, g5.main.version);
        assert.equal(g6.mainPruneAfter, undefined, 'the debt is cleared');
        assert.equal(g6.mainPruneVersion, undefined);
        assert.equal(g6.generation, g5.generation + 1, 'clearing the debt does not publish a new generation');
        assert.equal(await reader1.countRows(), rowsAtG5, 'the reader holding m.prev still reads');
        assert.ok((await f.search('gammaThree')).length > 0, 'search still works');

        // The debt is gone for good: a later run does not touch main again.
        const before = mainOptimizes();
        await clock.at(2 * E + 60 * 60_000, async () => {
          f.write('r1', 'src/c.ts', fn('deltaThree'));
          f.commit('r1');
          await f.index();
        });
        assert.equal(mainOptimizes(), before, 'no main prune once the debt is paid');
        reader1.close();
      } finally { clock.restore(); }
      reader0.close(); db.close();
    }));
  });
});
