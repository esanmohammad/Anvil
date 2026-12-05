/**
 * Cluster status: every search worker's memory (process.memoryUsage()) shows
 * in /admin/api/status, whichever worker answers; without
 * CODE_SEARCH_SEARCH_HOST=1 there is no search host in status or metrics.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, tmp, baseEnv, spawnProc, getJson, waitFor, exitWithin } from './_harness.js';

let root: string;

before(() => { root = tmp('cs-cst-'); });
after(() => rmSync(root, { recursive: true, force: true }));

describe('cluster status', () => {
  it("reports each worker's memory", async () => {
    const env = baseEnv({ home: join(root, 'home'), dataDir: join(root, 'data'), extra: { CODE_SEARCH_WORKERS: '2' } });
    const p = spawnProc(BIN.mcp, ['--serve', '--port', '47406'], env);
    const base = 'http://127.0.0.1:47406';
    try {
      await waitFor(async () => (await getJson(`${base}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
      let workers: any[] = [];
      await waitFor(async () => {
        for (let i = 0; i < 4; i++) {
          workers = (await getJson(`${base}/admin/api/status`)).body.workers ?? [];
          if (workers.length !== 2) return false;
        }
        return true;
      }, 15_000, `both workers' memory in every worker's status\n${p.stderr()}`);
      assert.notEqual(workers[0].pid, workers[1].pid);
      for (const w of workers) {
        assert.ok(Number.isInteger(w.pid) && w.pid > 0, JSON.stringify(w));
        assert.ok(w.rss > 0 && w.heapUsed > 0, JSON.stringify(w));
        assert.ok(w.external >= 0 && w.arrayBuffers >= 0, JSON.stringify(w));
      }
      // No search host unless CODE_SEARCH_SEARCH_HOST=1.
      assert.equal((await getJson(`${base}/admin/api/status`)).body.searchHost, undefined);
      assert.doesNotMatch(await (await fetch(`${base}/metrics`)).text(), /search_host/);
    } finally {
      p.child.kill('SIGTERM');
      await exitWithin(p, 5_000);
    }
  });
});
