/**
 * /admin/api/status shows a `sideIndex` block with CODE_SEARCH_SIDE_INDEX=1
 * and no such key without it. The block's values are
 * covered in knowledge-core's side-index-schedule test.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, tmp, baseEnv, spawnProc, getJson, waitFor, exitWithin } from './_harness.js';

let root: string;

before(() => { root = tmp('cs-sis-'); });
after(() => rmSync(root, { recursive: true, force: true }));

async function adminStatus(port: number, extra: Record<string, string>): Promise<any> {
  const env = baseEnv({ home: join(root, `home-${port}`), dataDir: join(root, `data-${port}`), extra });
  const p = spawnProc(BIN.mcp, ['--serve', '--port', String(port)], env);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => (await getJson(`${base}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
    const r = await getJson(`${base}/admin/api/status`);
    assert.equal(r.status, 200);
    assert.equal((await getJson(`${base}/status`)).body.sideIndex, undefined, 'the unauthenticated /status never carries it');
    return r.body;
  } finally {
    p.child.kill('SIGTERM');
    await exitWithin(p, 5_000);
  }
}

describe('side index status block', () => {
  it('is absent with the flag off', async () => {
    assert.equal((await adminStatus(47440, {})).sideIndex, undefined);
  });
  it('is present with the flag on: settings, windows, no manifest yet', async () => {
    const s = (await adminStatus(47441, {
      CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '02:00-04:00', CODE_SEARCH_SIDE_MAX_ROWS: '5000',
    })).sideIndex;
    assert.equal(s.enabled, true);
    assert.equal(s.manifest, false);
    assert.equal(s.foldWindow, '02:00-04:00');
    assert.equal(s.heavyWindow, '02:00-04:00', 'defaults to the fold window');
    assert.equal(s.sideMaxRows, 5000);
    assert.match(s.nextFoldWindow, /^\d{4}-\d{2}-\d{2}T02:00:00\.000Z$/);
    assert.equal(typeof s.inFoldWindow, 'boolean');
  });
});
