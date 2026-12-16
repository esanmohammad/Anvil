/**
 * A chunk whose text starts with a UTF-8 BOM (U+FEFF): LanceDB stores the
 * bytes, but apache-arrow decodes each string with a default TextDecoder,
 * which drops a leading BOM. The run's expected digest must be of the row as
 * it reads back, or the pre-publish check fails on every run
 * (a third-party file starting with a BOM stopped every publish).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSideManifest } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };
const BOM_FILE = '﻿/*\nCopyright (c) 2003-2011, CKSource. All rights reserved.\n*/\n\n' + fn('omega');

async function withEnv(vars: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { await body(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

describe('side index: chunks starting with a BOM', () => {
  it('a side run adding a BOM file publishes', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') });
      await f.index();
      const g1 = (await readSideManifest(f.storage().blobs))!;
      f.write('r0', 'p6copy/plugin.js', BOM_FILE);
      f.commit('r0');
      await f.index();
      const g2 = (await readSideManifest(f.storage().blobs))!;
      assert.equal(g2.generation, g1.generation + 1, 'the run published');
      assert.ok(g2.side.rows > g1.side.rows, 'the BOM file\'s rows are in the side');
    }));
  });

  it('a repo whose BOM file is already in main publishes when another file changes', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha'), 'p6copy/plugin.js': BOM_FILE });
      await f.index();
      const g1 = (await readSideManifest(f.storage().blobs))!;
      f.write('r0', 'src/a.ts', fn('alpha', ' + 1'));
      f.commit('r0');
      await f.index();
      const g2 = (await readSideManifest(f.storage().blobs))!;
      assert.equal(g2.generation, g1.generation + 1, 'the run published');
    }));
  });
});
