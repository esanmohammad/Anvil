/**
 * Side index version cleanup: an optimize that runs before a publish must never delete a version the
 * published manifest pins, even though LanceDB 0.27.2 turns cleanupOlderThan
 * into an age at call time and prunes after compaction (so the effective
 * cutoff lands later by the optimize's duration). The shift is simulated by
 * moving every cutoff passed to Table.optimize later by 30 minutes; no real
 * waiting is needed.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSideManifest, VectorStore } from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '@esankhan3/anvil-knowledge-core';
import { resolveVectorTarget } from '../storage/resolve.js';
import { cleanupCutoff, rollbackToManifest } from '../side-index/rollback.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const SHIFT_MS = 30 * 60_000;

async function versionsOf(f: KbFixture, table: 'chunks' | 'chunks_side'): Promise<number[]> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const tbl = await db.openTable(table);
  const out = (await tbl.listVersions()).map((v: { version: number }) => v.version);
  tbl.close(); db.close();
  return out;
}

/** Make every Table.optimize prune `SHIFT_MS` later than asked, as a slow optimize does. */
async function shiftOptimizeCutoffs(f: KbFixture): Promise<() => void> {
  const t = resolveVectorTarget(f.project, f.config);
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(t.uri);
  const probe = await db.openTable('chunks');
  const proto = Object.getPrototypeOf(probe);
  probe.close(); db.close();
  const real = proto.optimize;
  proto.optimize = function (this: unknown, opts?: { cleanupOlderThan?: Date }) {
    const shifted = opts?.cleanupOlderThan ? { ...opts, cleanupOlderThan: new Date(opts.cleanupOlderThan.getTime() + SHIFT_MS) } : opts;
    return real.call(this, shifted);
  };
  return () => { proto.optimize = real; };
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

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000', CODE_SEARCH_LANCE_RETENTION_HOURS: '0.0000001' };

const manifestOf = (f: KbFixture): Promise<SideManifest | null> => readSideManifest(f.storage().blobs);

describe('side index version cleanup', () => {
  it('cleanupCutoff keeps the previous manifest 1 h plus the measured duration', () => {
    const at = (ms: number): string => new Date(ms).toISOString();
    const now = Date.parse('2026-12-12T12:00:00Z');
    const m = {
      main: { version: 5, versionTime: at(now - 10 * 60_000) }, side: { version: 5, versionTime: at(now - 9 * 60_000) },
      prev: { main: { version: 3, versionTime: at(now - 30 * 60_000) }, side: { version: 4, versionTime: at(now - 40 * 60_000) } },
    } as unknown as SideManifest;
    const was = process.env.CODE_SEARCH_LANCE_RETENTION_HOURS;
    delete process.env.CODE_SEARCH_LANCE_RETENTION_HOURS;
    try {
      // The older of the previous manifest's times (40 min ago) and now - 1 h (60 min ago): the latter, less 1 h and 2 min.
      assert.equal(cleanupCutoff(m, new Date(now), 120_000).getTime(), now - 60 * 60_000 - 3_600_000 - 120_000);
      process.env.CODE_SEARCH_LANCE_RETENTION_HOURS = '0.1'; // 6 min: the previous manifest's side version binds
      assert.equal(cleanupCutoff(m, new Date(now), 0).getTime(), now - 40 * 60_000 - 3_600_000);
    } finally {
      if (was === undefined) delete process.env.CODE_SEARCH_LANCE_RETENTION_HOURS; else process.env.CODE_SEARCH_LANCE_RETENTION_HOURS = was;
    }
  });

  it('an optimize that prunes later than asked never deletes the published manifest\'s versions (side run and fold-in)', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta'), 'src/b.ts': fn('gamma') });
      await f.index(); // G1
      const unshift = await shiftOptimizeCutoffs(f);
      try {
        const g1 = (await manifestOf(f))!;
        f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
        f.git('r0', 'add', '-A'); f.commit('r0');
        await f.index(); // G2: a side run
        const g2 = (await manifestOf(f))!;
        assert.equal(g2.generation, g1.generation + 1);
        assert.ok((await versionsOf(f, 'chunks_side')).includes(g1.side.version), `G1's side version ${g1.side.version} survives the side run's optimize`);
        assert.ok((await versionsOf(f, 'chunks')).includes(g1.main.version), `G1's main version ${g1.main.version} survives`);

        f.write('r0', 'src/b.ts', fn('gammaTwo'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index()); // G3: a fold-in
        const g3 = (await manifestOf(f))!;
        assert.equal(g3.foldEpoch, g2.foldEpoch + 1);
        assert.ok((await versionsOf(f, 'chunks')).includes(g2.main.version), `G2's main version ${g2.main.version} survives the fold-in's optimize`);
        assert.ok((await versionsOf(f, 'chunks_side')).includes(g2.side.version), `G2's side version ${g2.side.version} survives`);
      } finally { unshift(); }
    }));
  });

  it('a rollback to a version that no longer exists fails loudly', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') });
      await f.index();
      const g = (await manifestOf(f))!;
      const tg = resolveVectorTarget(f.project, f.config);
      const main = new VectorStore(tg.uri, tg.storageOptions, tg.cacheBudget, tg.indexConfig);
      const side = new VectorStore(tg.uri, tg.storageOptions, tg.cacheBudget, tg.indexConfig, { tableName: 'chunks_side' });
      await main.init(); await side.init();
      await main.rawTable().delete(`id = 'nothing'`); // a version newer than G's, so a rollback is due
      const gone = { ...g, main: { ...g.main, version: 9999 } } as SideManifest;
      await assert.rejects(rollbackToManifest(main, side, gone, f.storage().blobs, () => {}), /version 9999 of table chunks.*no longer exists/);
    }));
  });
});
