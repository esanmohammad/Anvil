/**
 * Index coverage at publish: no snapshot is published
 * whose indexes leave rows unindexed (PhraseQuery reads only indexed rows, and
 * optimizeIndexes swallows its errors).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSideManifest } from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '@esankhan3/anvil-knowledge-core';
import { resolveVectorTarget } from '../storage/resolve.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };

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

const manifestOf = (f: KbFixture): Promise<SideManifest | null> => readSideManifest(f.storage().blobs);

/** Make Table.optimize of `table` throw (as a failing optimize does; optimizeIndexes swallows it). */
async function failOptimizeOf(f: KbFixture, table: string): Promise<() => void> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const probe = await db.openTable('chunks');
  const proto = Object.getPrototypeOf(probe);
  probe.close(); db.close();
  const real = proto.optimize;
  proto.optimize = function (this: { name: string }, ...args: unknown[]) {
    if (this.name === table) return Promise.reject(new Error('injected optimize failure'));
    return real.apply(this, args);
  };
  return () => { proto.optimize = real; };
}

describe('index coverage at publish', () => {
  it('a run whose side optimize failed does not publish rows the side\'s indexes do not cover', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
      await f.index();
      const g1 = (await manifestOf(f))!;
      f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
      f.commit('r0');
      const restore = await failOptimizeOf(f, 'chunks_side');
      try {
        await assert.rejects(f.index(), /verification failed.*differences/);
      } finally { restore(); }
      assert.equal((await manifestOf(f))!.generation, g1.generation, 'nothing was published');
      await f.index(); // the next run, with a working optimize, publishes
      assert.equal((await manifestOf(f))!.generation, g1.generation + 1);
    }));
  });

  it('a fold-in whose main optimize failed does not publish rows main\'s indexes do not cover', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
      await f.index();
      f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
      f.commit('r0');
      await f.index();
      const g2 = (await manifestOf(f))!;
      f.write('r0', 'src/b.ts', fn('gamma'));
      f.commit('r0');
      const restore = await failOptimizeOf(f, 'chunks');
      try {
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, async () => {
          await assert.rejects(f.index(), /verification failed.*differences/);
        });
      } finally { restore(); }
      assert.equal((await manifestOf(f))!.generation, g2.generation, 'nothing was published');
    }));
  });
});
