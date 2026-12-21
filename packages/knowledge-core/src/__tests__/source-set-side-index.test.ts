/**
 * The upgrade run with the side index on (CODE_SEARCH_SIDE_INDEX=1), over a
 * main table that already holds repos stamped with the previous source set
 * (v2): some repos hold only .go / .ts files, one also holds a new .rb file.
 * The run writes only the .rb chunks to the side table; main keeps every row
 * (none is deleted or rewritten), repos without new-language files add 0 rows,
 * and the published side table stays as small as the new files.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKBFromPath, embedFromPath, invalidateRetriever, openSnapshotTables, readSideManifest, VectorStore,
} from '@esankhan3/anvil-knowledge-core';
import { indexedRepoNames, iterateRepoChunks } from '../repo-chunks.js';
import { resolveVectorTarget } from '../storage/resolve.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };
const PREVIOUS_SOURCE_SET = 2;
const RB_FILE = 'app/ledger.rb';
const GO = (name: string): string => `package main\n\nfunc ${name}(n int) int {\n\tx := n * ${name.length}\n\treturn x + len("${name}")\n}\n`;
const RB = 'module Shop\n  class Ledger\n    def reconcile_entries(batch)\n      batch.size\n    end\n\n    def self.open(path)\n      new(path)\n    end\n  end\nend\n';

async function withEnv(vars: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { await body(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

async function run(f: KbFixture): Promise<void> {
  await buildKBFromPath(f.project, f.ws, { config: f.config });
  await embedFromPath(f.project, { config: f.config });
  await invalidateRetriever(f.project);
}

async function repoOfId(f: KbFixture): Promise<Map<string, string>> {
  const blobs = f.storage().blobs;
  const out = new Map<string, string>();
  for (const repo of await indexedRepoNames(blobs)) {
    for await (const c of iterateRepoChunks(blobs, [repo])) out.set(c.id, repo);
  }
  return out;
}

async function scenario(f: KbFixture): Promise<void> {
  f.repo('go-only', { 'cmd/main.go': GO('RunMain'), 'lib/util.go': GO('Helper') });
  f.repo('ts-only', { 'src/a.ts': fn('alphaSvc'), 'src/b.ts': fn('betaSvc') });
  f.repo('go-ts', { 'a/x.go': GO('Convert'), 'web/y.ts': fn('gammaWeb') });
  f.repo('ruby-svc', { 'cmd/main.go': GO('Serve'), [RB_FILE]: RB });

  // The previous release: .rb not indexable, sourceSetVersion 2.
  f.config.chunking.ignorePatterns = ['ledger.rb'];
  await run(f);
  for (const repo of ['go-only', 'ts-only', 'go-ts', 'ruby-svc']) {
    const meta = (await f.storage().blobs.getJson<Record<string, unknown>>(`${repo}/index_meta.json`))!;
    meta.sourceSetVersion = PREVIOUS_SOURCE_SET;
    await f.storage().blobs.putJson(`${repo}/index_meta.json`, meta);
  }
  delete f.config.chunking.ignorePatterns;

  const t = resolveVectorTarget(f.project, f.config);
  const main = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig);
  const side = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig, { tableName: 'chunks_side' });
  await main.init();
  await side.init();
  const idsOf = async (table: { query: () => { select: (c: string[]) => { toArray: () => Promise<unknown[]> } } }) =>
    ((await table.query().select(['id']).toArray()) as Array<{ id: string }>).map((r) => r.id);
  const g0 = await readSideManifest(f.storage().blobs);
  const mainBefore = g0
    ? await idsOf((await openSnapshotTables(main, side, g0)).main)
    : (await main.getChunkIds(f.project));
  const rowsBefore = new Set(mainBefore);
  assert.ok(rowsBefore.size > 0, 'main holds the old index');
  const repoBefore = await repoOfId(f);

  // Upgrade run.
  await run(f);
  const g = await readSideManifest(f.storage().blobs);
  assert.ok(g, 'a side manifest is published');
  const snap = await openSnapshotTables(main, side, g);
  const mainAfter = await idsOf(snap.main);
  const sideAfter = await idsOf(snap.side);
  const repoAfter = await repoOfId(f);
  const rbIds = [...repoAfter].filter(([id, repo]) => repo === 'ruby-svc' && !repoBefore.has(id)).map(([id]) => id);

  assert.ok(rbIds.length > 0, '.rb chunks exist');
  assert.deepEqual([...sideAfter].sort(), [...rbIds].sort(), 'the side table holds exactly the .rb chunks');
  const sideByRepo = new Map<string, number>();
  for (const id of sideAfter) sideByRepo.set(repoAfter.get(id)!, (sideByRepo.get(repoAfter.get(id)!) ?? 0) + 1);
  for (const repo of ['go-only', 'ts-only', 'go-ts']) assert.equal(sideByRepo.get(repo) ?? 0, 0, `${repo}: no rows added`);
  assert.equal(sideByRepo.get('ruby-svc'), rbIds.length, 'ruby-svc: only the .rb rows added');
  assert.deepEqual([...mainAfter].sort(), [...rowsBefore].sort(), 'main: no row deleted, none added');
  assert.equal(mainAfter.length + sideAfter.length, rowsBefore.size + rbIds.length, 'live rows = old rows + .rb rows');
  assert.ok(sideAfter.length < mainAfter.length, `the side table is smaller than main (${sideAfter.length} of ${mainAfter.length + sideAfter.length} rows)`);
  console.log(`source-set side run: main rows before ${rowsBefore.size}, main rows after ${mainAfter.length}, side rows ${sideAfter.length} (= .rb chunks ${rbIds.length}), rows of the 3 repos without new-language files added: 0`);
}

describe('source set bump with the side index on', () => {
  it('adds only the new-language rows to the side table and leaves main untouched', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, scenario));
  });
});
