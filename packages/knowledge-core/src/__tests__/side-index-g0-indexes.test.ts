/**
 * First manifest: the side table holds every non-vector
 * index of main from the start, so phrase search through the snapshot works
 * before any run has written the side.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bindReader, embedFromPath, readSideManifest, VectorStore } from '@esankhan3/anvil-knowledge-core';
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

async function indexNames(f: KbFixture, table: string): Promise<string[]> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const tbl = await db.openTable(table);
  const names = ((await tbl.listIndices()) as Array<{ name: string; columns: string[] }>).filter((i) => !i.columns.includes('vector')).map((i) => i.name).sort();
  tbl.close(); db.close();
  return names;
}

describe('side table indexes at the first manifest', () => {
  it('the first manifest of an unchanged flag-off index pins a side with main\'s indexes, and phrase search through the snapshot finds main\'s rows', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
      await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, () => f.index()); // flag off
      const tg = resolveVectorTarget(f.project, f.config);
      const plain = new VectorStore(tg.uri, tg.storageOptions, tg.cacheBudget, tg.indexConfig);
      await plain.init();
      const direct = await plain.phraseSearch('export function alpha', 10);
      assert.ok(direct.length > 0, 'main finds the phrase');
      await withEnv(SIDE_ENV, async () => {
        await embedFromPath(f.project, { config: f.config }); // bootstrap, nothing changed
        const g = (await manifestOf(f))!;
        assert.equal(g.side.rows, 0);
        assert.deepEqual(await indexNames(f, 'chunks_side'), await indexNames(f, 'chunks'));
        const bound = (await bindReader(f.project, f.config, f.storage().blobs))!;
        const via = await bound.store.phraseSearch('export function alpha', 10);
        assert.deepEqual(via.map((s) => s.chunk.id).sort(), direct.map((s) => s.chunk.id).sort());
      });
    });
  });

  it('a main that already has a btree on entityName (built before its trigram index, as on older tables) bootstraps and publishes: the side gets the same scalar index', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
      await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, () => f.index()); // flag off
      // An older writer built the scalar btree on entityName before the trigram FTS index existed.
      const tg = resolveVectorTarget(f.project, f.config);
      const lancedb = await import('@lancedb/lancedb');
      const db = await lancedb.connect(tg.uri);
      const tbl = await db.openTable('chunks');
      const have = ((await tbl.listIndices()) as Array<{ name: string }>).map((i) => i.name);
      if (!have.includes('entityName_idx')) await tbl.createIndex('entityName', { config: lancedb.Index.btree() });
      tbl.close(); db.close();
      assert.ok((await indexNames(f, 'chunks')).includes('entityName_idx'));
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('gamma') }); // a change, so the run writes and verifies
      await withEnv(SIDE_ENV, async () => {
        await embedFromPath(f.project, { config: f.config });
        const g = await manifestOf(f);
        assert.ok(g, 'the run published a manifest (verification passed)');
        assert.ok((await indexNames(f, 'chunks_side')).includes('entityName_idx'), 'the side has the btree on entityName');
        assert.deepEqual(await indexNames(f, 'chunks_side'), await indexNames(f, 'chunks'));
      });
    });
  });

});
