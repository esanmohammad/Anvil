/**
 * nprobes calibration across server starts (cluster mode, so through the index
 * child process): the first index run after the server starts recalibrates
 * the vector index afresh; later runs recalibrate only when due (growth, a
 * training, new probe queries). A config file sets a small IVF_PQ index so
 * the writer trains and calibrates on a 300-chunk workspace.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BIN, tmp, makeRepo, baseEnv, spawnProc, getJson, waitFor, exitWithin, startFakeEmbedder, type FakeEmbedder, type Proc,
} from './_harness.js';

let root: string;
let ws: string;
let embedder: FakeEmbedder;

before(async () => {
  root = tmp('cs-cal-');
  ws = join(root, 'ws');
  makeRepo(ws, 'svc', Object.fromEntries(Array.from({ length: 300 }, (_, i) => [
    `src/m${i}.ts`, `export function handler${i}(a: number): number {\n  return a * ${i} + ${i * 7};\n}\n`,
  ])));
  embedder = await startFakeEmbedder(47404);
  mkdirSync(join(root, 'home', '.code-search'), { recursive: true });
  writeFileSync(join(root, 'home', '.code-search', 'config.yaml'), [
    'storage:',
    '  backends:',
    '    vector:',
    '      lancedb:',
    '        index: { type: ivf_pq, minRows: 256, numPartitions: 4, numSubVectors: 2 }',
    '',
  ].join('\n'));
});
after(async () => {
  await embedder.close();
  rmSync(root, { recursive: true, force: true });
});

describe('nprobes calibration and server starts', () => {
  it('the first index run after each server start recalibrates; later runs only when due', async () => {
    const env = baseEnv({
      home: join(root, 'home'),
      dataDir: join(root, 'data'),
      embedderUrl: embedder.url,
      extra: { CODE_SEARCH_WORKERS: '2' },
    });
    const base = 'http://127.0.0.1:47405';
    const serve = async (): Promise<Proc> => {
      const p = spawnProc(BIN.mcp, ['--serve', '--port', '47405'], env);
      await waitFor(async () => (await getJson(`${base}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
      await waitFor(() => (p.stderr().match(/Server running for/g) ?? []).length >= 2, 20_000, 'two workers');
      return p;
    };
    const index = async (p: Proc): Promise<void> => {
      const r = await getJson(`${base}/index`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: ws }),
      });
      assert.equal(r.status, 200, `${JSON.stringify(r.body)}\n${p.stderr()}`);
    };
    /** The calibrations a server logged: "nprobes=N (reason, …". */
    const calibrations = (p: Proc): string[] => p.stderr().match(/nprobes=\d+ \([^;]*/g) ?? [];
    const stop = async (p: Proc): Promise<void> => {
      p.child.kill('SIGTERM');
      await exitWithin(p, 5_000);
    };

    let p = await serve();
    try {
      await index(p); // builds the index and calibrates it
      await index(p);
      assert.equal(calibrations(p).length, 1, p.stderr());
      assert.doesNotMatch(calibrations(p)[0], /recalibrated/);
    } finally {
      await stop(p);
    }

    p = await serve();
    try {
      await index(p);
      await index(p);
      const runs = calibrations(p);
      assert.equal(runs.length, 1, p.stderr());
      assert.match(runs[0], /recalibrated at server start/);
    } finally {
      await stop(p);
    }
  });
});
