/**
 * Side run scope: a repo is treated as removed
 * only when buildKB removed it, never because index_stats.json is missing,
 * truncated (FsBlobStore.putJson writes in place) or lacks it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { embedFromPath, openSnapshotTables, readSideManifest, VectorStore } from '@esankhan3/anvil-knowledge-core';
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

/** Rows per repo of the snapshot `g` pins. */
async function rowsByRepo(f: KbFixture, g: SideManifest): Promise<Record<string, number>> {
  const t = resolveVectorTarget(f.project, f.config);
  const main = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig);
  const side = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig, { tableName: 'chunks_side' });
  await main.init(); await side.init();
  const snap = await openSnapshotTables(main, side, g);
  const out: Record<string, number> = {};
  for (const tbl of [snap.main, snap.side]) for (const r of await tbl.query().select(['repoName']).toArray()) out[r.repoName] = (out[r.repoName] ?? 0) + 1;
  return out;
}

const statsPath = (f: KbFixture): string => join(f.storage().basePath, 'index_stats.json');

async function seeded(f: KbFixture): Promise<SideManifest> {
  f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
  f.repo('r1', { 'src/b.ts': fn('gamma') + fn('delta') });
  await f.index();
  const g = (await manifestOf(f))!;
  assert.deepEqual(Object.keys(await rowsByRepo(f, g)).sort(), ['r0', 'r1']);
  return g;
}

describe('side run scope', () => {
  for (const [name, damage, message] of [
    ['truncated', (p: string) => writeFileSync(p, readFileSync(p, 'utf-8').slice(0, 20)), /index_stats\.json is unreadable/],
    ['missing', (p: string) => rmSync(p), /index_stats\.json is missing/],
    ['listing no repos', (p: string) => writeFileSync(p, JSON.stringify({ repos: [], totalChunks: 0 })), /No chunks found/],
  ] as const) {
    it(`an index_stats.json that is ${name} fails the run and publishes nothing`, async (t) => {
      await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
        const g1 = await seeded(f);
        damage(statsPath(f));
        await assert.rejects(embedFromPath(f.project, { config: f.config }), message);
        const g2 = (await manifestOf(f))!;
        assert.equal(g2.generation, g1.generation, 'nothing was published');
        assert.deepEqual(Object.keys(await rowsByRepo(f, g2)).sort(), ['r0', 'r1'], 'no repo lost its rows');
      }));
    });
  }

  it('a repo missing from the rollup, whose files are still there, is not removed', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g1 = await seeded(f);
      const p = statsPath(f);
      const stats = JSON.parse(readFileSync(p, 'utf-8'));
      stats.repos = stats.repos.filter((r: { name: string }) => r.name !== 'r1');
      writeFileSync(p, JSON.stringify(stats));
      await embedFromPath(f.project, { config: f.config });
      const g2 = (await manifestOf(f))!;
      assert.equal(g2.commits.r1, g1.commits.r1, 'r1 stays in the snapshot');
      assert.ok((await rowsByRepo(f, g2)).r1 > 0, 'r1 keeps its rows');
    }));
  });

  it('a repo buildKB removed is still removed', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await seeded(f);
      rmSync(join(f.ws, 'r1'), { recursive: true, force: true });
      await f.index();
      const g2 = (await manifestOf(f))!;
      assert.deepEqual(Object.keys(await rowsByRepo(f, g2)), ['r0']);
      assert.equal(g2.commits.r1, undefined);
    }));
  });
});
