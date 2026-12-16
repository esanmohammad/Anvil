/**
 * fresh/scheduler.ts on a fake clock: a run starts only when dirty, ready,
 * idle, past the interval and the first delay; a run held by the sync (409)
 * does not count; a swap during a run gives another run; a failed run keeps
 * the change; with the flag off there is no scheduler.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { IndexScheduler, schedulerSettings } from '../fresh/scheduler.js';
import { convertLayout } from '../fresh/clone-versions.js';
import { BIN, baseEnv, getJson, spawnProc, startFakeEmbedder, tmp, waitFor } from './_harness.js';
import { startFakeGitHub } from './_github-fake.js';
import { cloneInto, commitPush, head, makeOrigin, serverUrlOf } from './_fresh-fixture.js';

const MIN = 60_000;

/** A scheduler whose runs behave like trackedIndex: onRunStart at start, onRunEnd at the end, 409 when busy. */
function rig(opts: { intervalMs?: number; firstDelayMs?: number; foldDue?: () => Promise<boolean>; log?: (line: string) => void } = {}) {
  let clock = 0;
  const st = { ready: true, idle: true, runs: 0, fail: false, busy409: false, during: null as null | (() => void) };
  let finish: (() => void) | null = null;
  const s: IndexScheduler = new IndexScheduler({
    intervalMs: opts.intervalMs ?? 10 * MIN,
    firstDelayMs: opts.firstDelayMs ?? 0,
    isReady: () => st.ready,
    isIdle: () => st.idle,
    now: () => clock,
    log: opts.log ?? (() => {}),
    foldDue: opts.foldDue,
    startRun: () => {
      if (st.busy409) return Promise.reject(Object.assign(new Error('Indexing already in progress'), { status: 409 }));
      st.runs++;
      st.idle = false;
      s.onRunStart();
      return new Promise<void>((resolve, reject) => {
        finish = () => {
          st.during?.();
          st.idle = true;
          s.onRunEnd(!st.fail);
          if (st.fail) reject(new Error('run failed')); else resolve();
        };
      });
    },
  });
  const settle = async (): Promise<void> => { await new Promise((r) => setImmediate(r)); };
  return {
    s, st,
    advance: (ms: number) => { clock += ms; },
    endRun: async () => { finish!(); finish = null; await settle(); },
    settle,
  };
}

describe('index scheduler', () => {
  it('starts when dirty and the interval has passed since its last start', async () => {
    const r = rig();
    assert.equal(r.s.tick(), false, 'not dirty');
    r.s.markDirty();
    assert.equal(r.s.tick(), true);
    assert.equal(r.s.dirty, false, 'cleared at run start');
    await r.endRun();
    r.s.markDirty();
    r.advance(10 * MIN - 1);
    assert.equal(r.s.tick(), false, 'interval not passed');
    r.advance(1);
    assert.equal(r.s.tick(), true);
    assert.equal(r.st.runs, 2);
  });

  describe('side index: a due fold-in starts a run with no merges', () => {
    it('asks foldDue only when a run could start, and starts at the next tick after a yes', async () => {
      let asks = 0;
      let due = false;
      const r = rig({ firstDelayMs: 5 * MIN, foldDue: async () => { asks++; return due; } });
      r.advance(MIN);
      assert.equal(r.s.tick(), false, 'first delay not passed');
      r.advance(5 * MIN);
      assert.equal(asks, 0, 'not asked before a run could start');
      assert.equal(r.s.tick(), false, 'asks');
      await r.settle();
      assert.equal(asks, 1);
      assert.equal(r.s.tick(), false, 'answer was no; asks again');
      await r.settle();
      assert.equal(asks, 2);
      due = true;
      assert.equal(r.s.tick(), false, 'asks');
      await r.settle();
      assert.equal(r.s.tick(), true, 'yes: starts');
      assert.equal(r.st.runs, 1);
      due = false;
      await r.endRun();
      r.advance(10 * MIN);
      assert.equal(r.s.tick(), false, 'the run folded; asks, no');
      await r.settle();
      assert.equal(r.s.tick(), false);
      assert.equal(r.st.runs, 1);
    });

    it('keeps the interval and idle rules, and does not ask while a run is going or when dirty', async () => {
      let asks = 0;
      const r = rig({ foldDue: async () => { asks++; return true; } });
      assert.equal(r.s.tick(), false);
      await r.settle();
      assert.equal(r.s.tick(), true, 'fold due, ready, idle, no interval yet');
      assert.equal(asks, 1);
      r.s.onRunEnd(true);
      r.st.idle = true;
      r.advance(3 * MIN);
      assert.equal(r.s.tick(), false, 'interval counts from the last start');
      r.advance(7 * MIN);
      r.st.idle = false;
      assert.equal(r.s.tick(), false, 'a run is going');
      assert.equal(asks, 1);
      r.st.idle = true;
      r.s.markDirty();
      assert.equal(r.s.tick(), true, 'dirty starts without asking');
      assert.equal(asks, 1);
    });

    it('drops a yes that arrives after a run started, and logs a failed check', async () => {
      let answer!: (v: boolean) => void;
      const lines: string[] = [];
      let fail = false;
      const r = rig({
        log: (l) => lines.push(l),
        foldDue: () => (fail ? Promise.reject(new Error('manifest unreadable')) : new Promise<boolean>((res) => { answer = res; })),
      });
      assert.equal(r.s.tick(), false, 'asks');
      r.s.onRunStart(); // the sync's run starts meanwhile
      answer(true);
      await r.settle();
      r.advance(10 * MIN);
      fail = true;
      assert.equal(r.s.tick(), false, 'the old yes was dropped: asks again');
      await r.settle();
      assert.deepEqual(lines, ['[index-on-change] fold-in check failed: manifest unreadable']);
      assert.equal(r.st.runs, 0);
    });

    it('without foldDue (side index off) nothing is asked and nothing starts', () => {
      const r = rig();
      assert.equal(r.s.tick(), false);
      r.advance(60 * MIN);
      assert.equal(r.s.tick(), false);
      assert.equal(r.st.runs, 0);
    });
  });

  it('waits the first delay after the server is ready, and never runs before ready (clone root unknown)', () => {
    const r = rig({ firstDelayMs: 5 * MIN });
    r.st.ready = false;
    r.s.markDirty();
    r.advance(60 * MIN);
    assert.equal(r.s.tick(), false);
    r.st.ready = true;
    assert.equal(r.s.tick(), false, 'ready now: first delay starts');
    r.advance(5 * MIN - 1);
    assert.equal(r.s.tick(), false);
    r.advance(1);
    assert.equal(r.s.tick(), true);
  });

  it('a run of the sync (POST /index) holds the tick; its start clears dirty; a 409 race does not count as a start', async () => {
    const r = rig();
    r.s.markDirty();
    // The sync's run is going: not idle.
    r.st.idle = false;
    r.s.onRunStart();
    assert.equal(r.s.tick(), false);
    r.s.markDirty(); // a swap during the sync's run
    r.st.idle = true;
    r.s.onRunEnd(true);
    // Another run slipped in between the idle check and the start: 409.
    r.st.busy409 = true;
    assert.equal(r.s.tick(), true);
    await r.settle();
    assert.equal(r.s.lastRunStart, null, '409: not a start');
    assert.equal(r.s.dirty, true);
    r.st.busy409 = false;
    assert.equal(r.s.tick(), true, 'later start, with no interval to wait');
    assert.equal(r.st.runs, 1);
  });

  it('a swap during a run gives a second run after the interval', async () => {
    const r = rig();
    r.s.markDirty();
    assert.equal(r.s.tick(), true);
    r.st.during = () => r.s.markDirty();
    r.advance(3 * MIN);
    await r.endRun();
    assert.equal(r.s.dirty, true);
    assert.equal(r.s.tick(), false, 'interval counts from the last start');
    r.advance(7 * MIN);
    assert.equal(r.s.tick(), true);
    assert.equal(r.st.runs, 2);
  });

  it('a failed run keeps the change, and the next start waits one interval', async () => {
    const r = rig();
    r.s.markDirty();
    r.s.tick();
    r.st.fail = true;
    await r.endRun();
    assert.equal(r.s.dirty, true);
    assert.equal(r.s.tick(), false);
    r.advance(10 * MIN);
    r.st.fail = false;
    assert.equal(r.s.tick(), true);
  });

  it('flag off: no scheduler; settings parse minutes and the first delay', () => {
    assert.equal(schedulerSettings({}), null);
    assert.equal(schedulerSettings({ CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: '' }), null);
    assert.equal(schedulerSettings({ CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: '0' }), null);
    assert.equal(schedulerSettings({ CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: 'ten' }), null);
    assert.deepEqual(schedulerSettings({ CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: '20' }), { intervalMs: 20 * MIN, firstDelayMs: 20 * MIN });
    assert.deepEqual(schedulerSettings({ CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: '10', CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S: '90' }), { intervalMs: 10 * MIN, firstDelayMs: 90_000 });
  });
});

describe('server wiring (cluster primary, real processes)', () => {
  it('flags on: a merge is polled, swapped and indexed on change; freshness shows in /admin/api/status', async () => {
    const dir = tmp('sw-');
    const fake = await startFakeGitHub();
    const emb = await startFakeEmbedder(47432);
    try {
      const root = join(dir, 'root');
      const a = makeOrigin(dir, 'acme', 'orders', { 'src/orders.ts': 'export const topic = 1;\n' });
      cloneInto(root, 'orders', a);
      await convertLayout(root);
      fake.acceptedTokens = new Set(['ghp_static']);
      fake.graph.orgs.set('acme', [{ name: 'orders', oid: head(a.work) }]);
      const env = baseEnv({
        home: join(dir, 'home'), dataDir: join(dir, 'data'), embedderUrl: emb.url,
        extra: {
          CODE_SEARCH_WORKERS: '2', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_MERGE_POLL_SECONDS: '1',
          CODE_SEARCH_INDEX_ON_CHANGE_MINUTES: '0.01', CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S: '0',
          INDEX_ORGS: 'acme', GITHUB_TOKEN: 'ghp_static', GITHUB_API_URL: fake.url, GITHUB_SERVER_URL: serverUrlOf(dir),
        },
      });
      const p = spawnProc(BIN.mcp, ['--serve', root, '--port', '47431'], env);
      const base = 'http://127.0.0.1:47431';
      try {
        await waitFor(async () => (await getJson(`${base}/status`)).body.indexReady === true, 60_000, `ready\n${p.stderr()}`);
        const oid = commitPush(a, { 'src/orders.ts': 'export const topic = 2;\n' });
        fake.graph.orgs.set('acme', [{ name: 'orders', oid, pushedAt: new Date().toISOString() }]);
        await waitFor(() => head(join(root, 'orders')) === oid, 30_000, `swap\n${p.stderr()}`);
        await waitFor(async () => {
          const st = (await getJson(`${base}/admin/api/status`)).body;
          return st.indexing.lastChecked.at !== null && st.indexing.updates.some((u: any) => u.label === 'index-on-change') && st.indexing.status === 'idle';
        }, 60_000, `index on change\n${p.stderr()}`);
        const st = (await getJson(`${base}/admin/api/status`)).body;
        assert.equal(st.freshness.enabled, true);
        assert.equal(st.freshness.intervalS, 1);
        assert.ok(st.freshness.orgs.acme.lastOkAt);
        assert.ok(st.freshness.lastSwapAt);
        assert.match(p.stderr(), /\[poller\] orders [0-9a-f]{12} -> [0-9a-f]{12} pushed /);
        assert.match(p.stderr(), /\[swap\] \d{4}-\d\d-\d\dT[\d:.]+Z index run done \(index-on-change\)/);
        assert.match(p.stderr(), /\[swap\] \S+ worker \d+ warmed/);
        assert.doesNotMatch(p.stderr(), /ghp_static/);
        // The poller runs in the primary; the worker answering /metrics serves its metrics.
        await waitFor(async () => /^poller_swaps_total\{outcome="swapped"\} 1$/m.test(await (await fetch(`${base}/metrics`)).text()), 10_000, 'poller metrics on a worker');
        const text = await (await fetch(`${base}/metrics`)).text();
        assert.match(text, /^poller_cycles_total\{org="acme",outcome="ok"\} \d+$/m);
        assert.match(text, /^poller_visible_seconds_count 1$/m);
      } finally {
        p.kill();
        await p.exited;
      }
    } finally {
      await emb.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a poll interval without CODE_SEARCH_FRESH_CLONES=1 logs why the poller is off; flags off: no freshness in the status, no poller metrics', async () => {
    const dir = tmp('sw-');
    const emb = await startFakeEmbedder(47432);
    try {
      const root = join(dir, 'root');
      cloneInto(root, 'orders', makeOrigin(dir, 'acme', 'orders'));
      for (const [extra, port] of [[{ CODE_SEARCH_MERGE_POLL_SECONDS: '120' }, '47433'], [{}, '47434']] as const) {
        const p = spawnProc(BIN.mcp, ['--serve', root, '--port', port], baseEnv({ home: join(dir, 'home'), dataDir: join(dir, `data${port}`), embedderUrl: emb.url, extra: { ...extra } }));
        try {
          await waitFor(async () => (await getJson(`http://127.0.0.1:${port}/status`)).body.indexReady === true, 60_000, `ready\n${p.stderr()}`);
          const st = (await getJson(`http://127.0.0.1:${port}/admin/api/status`)).body;
          assert.equal('freshness' in st, false);
          assert.doesNotMatch(await (await fetch(`http://127.0.0.1:${port}/metrics`)).text(), /poller_/);
          if ('CODE_SEARCH_MERGE_POLL_SECONDS' in extra) assert.match(p.stderr(), /\[poller\] off: CODE_SEARCH_FRESH_CLONES is not 1/);
          else assert.doesNotMatch(p.stderr(), /\[poller\]|\[index-on-change\]/);
        } finally {
          p.kill();
          await p.exited;
        }
      }
    } finally {
      await emb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
