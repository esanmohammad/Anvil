/**
 * The ref cache: bare origins on disk
 * fetched through GITHUB_SERVER_URL=file://..., a fake GitHub client that
 * counts API calls, injectable process runner, disk and clock. The Zoekt part
 * needs the binaries (ZOEKT_SKIP_REASON). The IPC part is ref-pool.test.ts.
 */

import cluster, { type Worker } from 'node:cluster';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RefCache, REF_LIMITS, RefError, defaultRun, validRef, type RefCacheOptions, type RefLease, type RefStore, type RefTarget, type RunFn } from '../ref-cache.js';
import { serveRefPool } from '../ref-pool.js';
import { ZoektClient, ZoektGrep, abortError } from '../zoekt/index.js';
import { decodeListResponse, encodeListRequest } from '../zoekt/proto.js';
import { ZOEKT_BIN, ZOEKT_SKIP_REASON, freePort, git, startZoekt, tmpDir, type ZoektServer } from './_zoekt.js';
import { FakeGitHub, addRepo, deleteBranch, fakeCreds, makeRefFixture, manyShas, pushCommit, treeDigest, type RefFixture } from './_ref-fixture.js';

const SAVED = { ...REF_LIMITS };
const GiB = 1024 ** 3;
const TOKEN = 'ghp_FAKE0123456789abcdefghijklmnopqrstuv';

interface Rig {
  fx: RefFixture;
  cacheDir: string;
  gh: FakeGitHub;
  creds: ReturnType<typeof fakeCreds>;
  spawns: { git: number; zoekt: number; all: Array<{ cmd: string; args: string[]; env: Record<string, string> }> };
  logs: string[];
  clock: { t: number };
  cache: RefCache;
  /** Replaces the process runner of every cache made by this rig (default: the real one). */
  hook: RunFn | null;
  make(over?: Partial<RefCacheOptions>): RefCache;
}

const bigDisk = async () => ({ bavail: 100 * GiB, bsize: 1 });

function rig(repos: string[] = ['alpha'], over: Partial<RefCacheOptions> = {}): Rig {
  const fx = makeRefFixture(tmpDir('rc-'), repos);
  const cacheDir = join(fx.tmp, 'cache');
  const gh = new FakeGitHub(fx);
  const creds = fakeCreds('none');
  const spawns: Rig['spawns'] = { git: 0, zoekt: 0, all: [] };
  const logs: string[] = [];
  const clock = { t: 1_800_000_000_000 };
  const counting: RunFn = (cmd, args, o) => {
    spawns.all.push({ cmd, args, env: o.env });
    if (cmd === 'git') spawns.git++; else spawns.zoekt++;
    return (r.hook ?? defaultRun)(cmd, args, o);
  };
  const r: Rig = {
    fx, cacheDir, gh, creds, spawns, logs, clock, hook: null,
    cache: null as unknown as RefCache,
    make: (o = {}) => new RefCache({
      dir: cacheDir, creds, client: gh, zoektAddr: '127.0.0.1:1', fileLimit: 2097152,
      now: () => clock.t, run: counting, statfs: bigDisk, serverUrl: fx.serverUrl, zoektOn: false,
      log: (l) => logs.push(l), ...over, ...o,
    }),
  };
  r.cache = r.make();
  return r;
}

const acquire = (r: Rig, folder: string, ref: string, index = false, cache: RefCache = r.cache, signal?: AbortSignal) =>
  cache.acquire({ root: r.fx.root, folder, ref, index }, signal);
const cache = (r: Rig, folder: string, ref: string) => r.cache.acquire({ root: r.fx.root, folder, ref, index: false, tree: true });
const dirOf = (lease: RefLease): string => {
  assert.equal(lease.target.kind, 'tree');
  return (lease.target as { dir: string }).dir;
};
const textAt = (lease: RefLease, path: string): string => readFileSync(join(dirOf(lease), path), 'utf8');
const tmpEntries = (r: Rig) => readdirSync(join(r.cacheDir, 'tmp'));
const treeEntries = (r: Rig) => readdirSync(join(r.cacheDir, 'trees')).sort();
const rejectsWith = async (p: Promise<unknown>, code: string, re?: RegExp) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RefError, `a RefError, got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
};
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const waitUntil = async (f: () => boolean, ms = 10_000, what = 'condition') => {
  const until = Date.now() + ms;
  while (!f()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const GIT_SPAWNS_PER_FETCH = 6; // init, config url, config zoekt.name, fetch, checkout, rev-parse

describe('ref grammar (validRef)', () => {
  it('accepts branch, tag, qualified and hex forms', () => {
    for (const ok of ['main', 'feature/a/b', 'v1.10.0', 'refs/heads/x', 'heads/x', 'refs/tags/v1', 'tags/v1', 'HEAD', 'deadbeef', 'a'.repeat(40), 'x@y', 'ünï', '.hidden/x']) assert.ok(validRef(ok), ok);
  });
  it('rejects the invalid forms', () => {
    for (const bad of ['-x', 'a..b', 'a b', 'a\nb', 'x.lock', '@{1}', 'a//b', 'a/', '/a', 'a:b', 'a~1', 'a^', 'a*', '[a', 'a'.repeat(256), '', 'a?b', 'a\\b', 'a\x7fb', 'a\tb']) assert.ok(!validRef(bad), JSON.stringify(bad));
  });
});

describe('RefCache (git on file:// origins)', () => {
  let r: Rig;
  beforeEach(async () => {
    Object.assign(REF_LIMITS, SAVED);
    r = rig();
    await r.cache.start();
  });
  afterEach(async () => {
    r.cache.close();
    Object.assign(REF_LIMITS, SAVED);
    await sleep(20); // a job's trailing eviction pass
    rmSync(r.fx.tmp, { recursive: true, force: true });
  });

  it('1. the shortcut forms give default with no API call and no spawn', async () => {
    const { m2 } = r.fx.repos.get('alpha')!;
    for (const ref of ['HEAD', 'main', 'refs/heads/main', 'heads/main', m2.slice(0, 7), m2, m2.slice(0, 12).toUpperCase()]) {
      const lease = await acquire(r, 'alpha', ref);
      assert.deepEqual(lease.target, { kind: 'default', folder: 'alpha', commit: m2 }, ref);
      assert.equal(lease.outcome, 'default');
      lease.release();
    }
    assert.equal(r.gh.calls.length, 0);
    assert.equal(r.spawns.all.length, 0);
  });

  it('1b. a name that resolves to the clone HEAD commit is the default too: one API call, no fetch', async () => {
    const { m2, work, bare } = r.fx.repos.get('alpha')!;
    // A branch at the same commit as main.
    git(work, 'branch', 'twin', 'main');
    git(work, 'push', '-q', bare, 'twin');
    const lease = await acquire(r, 'alpha', 'twin');
    assert.deepEqual(lease.target, { kind: 'default', folder: 'alpha', commit: m2 });
    assert.equal(r.gh.calls.length, 1);
    assert.equal(r.spawns.all.length, 0);
  });

  it('1c. tree: true serves the default branch, and a full SHA of the clone HEAD, as checkouts (the ref engine of a multi-repo grep)', async () => {
    const { m2 } = r.fx.repos.get('alpha')!;
    for (const ref of ['main', m2]) {
      const lease = await cache(r, 'alpha', ref);
      assert.equal(lease.target.kind, 'tree', ref);
      assert.equal(lease.target.commit, m2);
      assert.equal(textAt(lease, 'a.txt'), 'two\n');
      assert.equal((lease.target as { zoektFolder: string }).zoektFolder, `alpha@${m2}`);
      lease.release();
    }
    assert.equal(r.gh.calls.length, 1, 'only the name "main" needs the API; the full SHA does not');
    assert.equal(r.spawns.git, GIT_SPAWNS_PER_FETCH, 'one fetch for both');
  });

  it('2. a differing branch gives a tree with the branch bytes; both tags give the peeled commit; short and full SHAs', async () => {
    const { f1, m1 } = r.fx.repos.get('alpha')!;
    const b = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(b.target.kind, 'tree');
    assert.equal(b.target.commit, f1);
    assert.equal(textAt(b, 'branch-only.txt'), 'BRANCH_ONLY_TEXT\n');
    assert.equal(existsSync(join(dirOf(b), 'default-only.txt')), false);
    assert.equal((b.target as { zoektFolder: string }).zoektFolder, `alpha@${f1}`);
    assert.equal(dirOf(b), join(r.cacheDir, 'trees', `alpha@${f1}`));
    b.release();

    const v2 = await acquire(r, 'alpha', 'v2'); // annotated tag, peeled to F1: the branch's entry
    assert.equal(v2.target.commit, f1);
    v2.release();
    assert.equal(r.spawns.git, GIT_SPAWNS_PER_FETCH, 'the annotated tag and the branch are one entry');
    const v1 = await acquire(r, 'alpha', 'refs/tags/v1');
    assert.equal(v1.target.commit, m1);
    assert.equal(textAt(v1, 'a.txt'), 'one\n');
    v1.release();

    const before = r.gh.calls.length;
    const full = await acquire(r, 'alpha', m1);
    assert.equal(r.gh.calls.length, before, 'a full SHA makes no API call');
    assert.equal(full.target.commit, m1);
    full.release();
    const short = await acquire(r, 'alpha', m1.slice(0, 9));
    assert.equal(r.gh.calls.length, before + 1, 'a short SHA makes one');
    assert.equal(short.target.commit, m1);
    short.release();
    // git was only ever given a validated 40-hex SHA, never the caller's string.
    for (const s of r.spawns.all.filter((x) => x.args.includes('fetch'))) assert.match(s.args[s.args.length - 1], /^[0-9a-f]{40}$/);
    // No tree directory is a tmp leftover.
    assert.deepEqual(tmpEntries(r), []);
  });

  it('3. unknown names and unknown full SHAs give unknown_ref; invalid strings do no work at all', async () => {
    await rejectsWith(acquire(r, 'alpha', 'nope'), 'unknown_ref', /^unknown ref "nope" in acme\/alpha: GitHub has no branch, tag or commit of that name\. The default branch is main\.$/);
    await rejectsWith(acquire(r, 'alpha', 'f'.repeat(40)), 'unknown_ref'); // "not our ref"
    assert.deepEqual(tmpEntries(r), [], 'tmp is clean after the failed fetch');
    assert.deepEqual(treeEntries(r), []);
    r.gh.calls.length = 0;
    const spawned = r.spawns.all.length;
    const bad = ['-x', 'a..b', 'a b', 'a\nb', 'x.lock', '@{1}', 'a//b', 'a/', '/a', 'a:b', 'a~1', 'a^', 'a*', '[a', 'a'.repeat(256)];
    for (const ref of bad) await rejectsWith(acquire(r, 'alpha', ref), 'invalid_ref', /is not a valid branch, tag or commit name\.$/);
    assert.equal(r.gh.calls.length, 0);
    assert.equal(r.spawns.all.length, spawned);
  });

  it('3b. a repo GitHub does not show; a folder that is not a GitHub clone', async () => {
    addRepo(r.fx, 'ghost');
    r.fx.repos.delete('ghost'); // GitHub no longer shows it
    await rejectsWith(acquire(r, 'ghost', 'nope'), 'repo_not_visible', /^acme\/ghost is not visible/);
    mkdirSync(join(r.fx.root, 'plain'));
    await rejectsWith(acquire(r, 'plain', 'nope'), 'no_origin');
    await rejectsWith(acquire(r, 'missing-folder', 'nope'), 'no_origin');
  });

  it('4. a second acquire is a hit with no spawn; two concurrent first acquires make exactly one fetch', async () => {
    const [a, b] = await Promise.all([acquire(r, 'alpha', 'feature/a/b'), acquire(r, 'alpha', 'feature/a/b')]);
    assert.equal(r.spawns.git, GIT_SPAWNS_PER_FETCH);
    assert.equal(r.gh.calls.length, 1, 'one API call for two concurrent resolutions');
    assert.equal(a.target.commit, b.target.commit);
    assert.deepEqual([a.outcome, b.outcome], ['miss', 'miss']);
    assert.equal(r.cache.snapshot()[0].leases, 2);
    a.release(); b.release();
    assert.equal(r.cache.snapshot()[0].leases, 0);
    const c = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(c.outcome, 'hit');
    assert.equal(r.spawns.git, GIT_SPAWNS_PER_FETCH);
    assert.equal(r.gh.calls.length, 1, 'the resolution is cached');
    c.release();
  });

  it('4b. concurrent first acquires make one fetch even when the disk check is slow', async () => {
    const cache = r.make({ statfs: async () => { await sleep(30); return { bavail: 100 * GiB, bsize: 1 }; } });
    const { f1 } = r.fx.repos.get('alpha')!;
    const leases = await Promise.all([f1, f1, f1, f1].map((ref) => acquire(r, 'alpha', ref, false, cache)));
    assert.equal(r.spawns.git, GIT_SPAWNS_PER_FETCH);
    assert.equal(cache.snapshot()[0].leases, 4);
    for (const l of leases) l.release();
    cache.close();
  });

  it('5. the clone is untouched by fetches (digest of every entry, .git included)', async () => {
    const { clone, m1, f1 } = r.fx.repos.get('alpha')!;
    const before = treeDigest(clone);
    for (const ref of ['feature/a/b', 'v1', 'same', m1.slice(0, 8), f1]) (await acquire(r, 'alpha', ref)).release();
    assert.equal(r.cache.snapshot().length, 3, 'feature/a/b and f1 are one entry');
    assert.equal(treeDigest(clone), before);
  });

  describe('6. eviction', () => {
    const tick = (ms: number) => { r.clock.t += ms; };

    it('by size, least recently used first', async () => {
      for (const ref of ['feature/a/b', 'v1', 'same']) { (await acquire(r, 'alpha', ref)).release(); tick(1000); }
      (await acquire(r, 'alpha', 'feature/a/b')).release(); // touched: v1 is now the oldest
      tick(1000);
      const snap = r.cache.snapshot();
      const { m1 } = r.fx.repos.get('alpha')!;
      assert.equal(snap.length, 3);
      r.cache.maxBytes = snap.reduce((n, e) => n + e.bytes, 0) - 1;
      await r.cache.evict();
      const left = r.cache.snapshot().map((e) => e.key).sort();
      assert.equal(left.length, 2);
      assert.ok(!left.includes(`alpha@${m1}`), 'the least recently used entry went');
      assert.deepEqual(treeEntries(r), left);
    });

    it('a leased entry survives a forced eviction and goes after release()', async () => {
      const held = await acquire(r, 'alpha', 'feature/a/b');
      (await acquire(r, 'alpha', 'v1')).release();
      r.cache.maxBytes = 0;
      await r.cache.evict();
      assert.deepEqual(r.cache.snapshot().map((e) => e.key), [`alpha@${held.target.commit}`]);
      assert.ok(existsSync(join(dirOf(held), 'branch-only.txt')));
      assert.ok(r.logs.some((l) => /over the 0\.0 MB limit: every remaining entry is in use/.test(l)), r.logs.join('\n'));
      held.release();
      await r.cache.evict();
      assert.deepEqual(r.cache.snapshot(), []);
      assert.deepEqual(treeEntries(r), []);
    });

    it('a lease taken while the size pass is removing an earlier entry keeps its checkout (deterministic)', async () => {
      let gate: Promise<void> | null = null;
      const c = r.make({ rm: async (p) => { if (gate) { const g = gate; gate = null; await g; } rmSync(p, { recursive: true, force: true }); } });
      await c.start();
      for (const ref of ['v1', 'feature/a/b', 'same']) { (await acquire(r, 'alpha', ref, false, c)).release(); tick(1000); }
      let open!: () => void;
      gate = new Promise<void>((res) => { open = res; });
      c.maxBytes = 0; // every unleased entry goes, least recently used first: v1, feature/a/b, same
      const ev = c.evict(); // the pass has picked its list and waits inside the removal of v1
      await sleep(30);
      const held = await acquire(r, 'alpha', 'feature/a/b', false, c); // the second entry of that list
      open();
      await ev;
      assert.ok(existsSync(join(dirOf(held), 'branch-only.txt')), 'the leased checkout still exists after the pass');
      assert.deepEqual(c.snapshot().map((e) => `${e.key}:${e.leases}`), [`alpha@${held.target.commit}:1`]);
      held.release();
      await c.evict();
      assert.deepEqual(c.snapshot(), []);
      assert.deepEqual(treeEntries(r), []);
      c.close();
    });

    it('stress: concurrent acquires during repeated eviction passes always find their checkout', async () => {
      const c = r.make({});
      await c.start();
      c.maxBytes = 0;
      const refs = ['v1', 'feature/a/b', 'same'];
      let stop = false;
      let bad = 0;
      let used = 0;
      const evictor = (async () => { while (!stop) { tick(10); await c.evict(); await sleep(1); } })();
      const worker = async (ref: string) => {
        for (let i = 0; i < 25; i++) {
          const l = await acquire(r, 'alpha', ref, false, c);
          for (let k = 0; k < 4; k++) {
            if (!existsSync(join(dirOf(l), '.git'))) bad++;
            await sleep(2);
          }
          used++;
          l.release();
        }
      };
      await Promise.all([0, 1].flatMap(() => refs.map(worker)));
      stop = true;
      await evictor;
      assert.equal(used, 150);
      assert.equal(bad, 0, 'a leased checkout vanished');
      await c.evict();
      assert.deepEqual(c.snapshot(), []);
      c.close();
    });

    it('a lease nobody released expires after leaseMaxMs', async () => {
      const held = await acquire(r, 'alpha', 'feature/a/b');
      r.cache.maxBytes = 0;
      tick(REF_LIMITS.leaseMaxMs - 1000);
      await r.cache.evict();
      assert.equal(r.cache.snapshot().length, 1);
      tick(2000);
      await r.cache.evict();
      assert.equal(r.cache.snapshot().length, 0);
      held.release(); // a late release is harmless
    });

    it('by age (fake clock), only entries unused for more than 24 h', async () => {
      (await acquire(r, 'alpha', 'v1')).release();
      tick(REF_LIMITS.maxAgeMs - 60_000);
      (await acquire(r, 'alpha', 'feature/a/b')).release();
      tick(120_000);
      await r.cache.evict();
      assert.deepEqual(r.cache.snapshot().map((e) => e.key), [`alpha@${r.fx.repos.get('alpha')!.f1}`], 'v1 is over 24 h old, the branch is not');
    });
  });

  it('7. a force-pushed branch gives a new SHA after the TTL; a deleted branch gives unknown_ref', async () => {
    const { f1 } = r.fx.repos.get('alpha')!;
    const first = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(first.target.commit, f1);
    first.release();
    const f2 = pushCommit(r.fx, 'alpha', 'feature/a/b', 'later.txt', 'later\n');
    r.clock.t += REF_LIMITS.resolveTtlMs - 1000;
    const same = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(same.target.commit, f1, 'inside the TTL the cached SHA is used');
    same.release();
    r.clock.t += 2000;
    const moved = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(moved.target.commit, f2);
    assert.equal(textAt(moved, 'later.txt'), 'later\n');
    moved.release();
    assert.equal(r.cache.snapshot().length, 2, 'the old entry stays until evicted');

    const f3 = pushCommit(r.fx, 'alpha', 'feature/a/b', 'rewritten.txt', 'r\n', true);
    assert.notEqual(f3, f2);
    r.clock.t += REF_LIMITS.resolveTtlMs + 1000;
    const forced = await acquire(r, 'alpha', 'feature/a/b');
    assert.equal(forced.target.commit, f3);
    forced.release();

    deleteBranch(r.fx, 'alpha', 'feature/a/b');
    r.clock.t += REF_LIMITS.resolveTtlMs + 1000;
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b'), 'unknown_ref');
    const calls = r.gh.calls.length;
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b'), 'unknown_ref'); // the negative cache
    assert.equal(r.gh.calls.length, calls);
    r.clock.t += REF_LIMITS.unknownTtlMs + 1000;
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b'), 'unknown_ref');
    assert.equal(r.gh.calls.length, calls + 1, 'asked again after the negative TTL');
  });

  describe('8. slow fetches', () => {
    /** A runner whose `git fetch` blocks until released (or killed by the abort signal). */
    function slowRig() {
      const waiting: Array<() => void> = [];
      let started = 0;
      const run: RunFn = async (cmd, args, o) => {
        if (!args.includes('fetch')) return defaultRun(cmd, args, o);
        started++;
        await new Promise<void>((res) => { waiting.push(res); o.signal?.addEventListener('abort', () => res(), { once: true }); });
        if (o.signal?.aborted) return { code: null, stdout: '', stderr: '' };
        return defaultRun(cmd, args, o);
      };
      return { run, release: () => { for (const w of waiting.splice(0)) w(); }, started: () => started };
    }

    it('at waitMs the caller gets still_fetching, the fetch completes, and the next acquire hits', async () => {
      REF_LIMITS.waitMs = 100;
      const slow = slowRig();
      const cache = r.make({ run: slow.run });
      await rejectsWith(acquire(r, 'alpha', 'feature/a/b', false, cache), 'still_fetching', /^fetching feature\/a\/b of acme\/alpha from GitHub \(\d+ s so far\); it continues in the background\. Retry in a minute\.$/);
      // On a slow runner the steps before the fetch can outlast waitMs: wait for the fetch to start, then release it.
      await waitUntil(() => slow.started() === 1, 10_000, 'the fetch to start');
      slow.release();
      await waitUntil(() => cache.snapshot().length === 1, 10_000, 'the background fetch');
      assert.equal(cache.snapshot()[0].leases, 0, 'the caller that left holds no lease');
      const hit = await acquire(r, 'alpha', 'feature/a/b', false, cache);
      assert.equal(hit.outcome, 'hit');
      assert.equal(slow.started(), 1, 'no second fetch');
      hit.release();
      cache.close();
    });

    it('an abort while waiting leaves the wait; the fetch goes on', async () => {
      const slow = slowRig();
      const cache = r.make({ run: slow.run });
      const ctl = new AbortController();
      const p = acquire(r, 'alpha', 'feature/a/b', false, cache, ctl.signal);
      await waitUntil(() => slow.started() === 1, 10_000, 'the fetch to start');
      ctl.abort();
      await assert.rejects(p, (e: Error & { code?: string }) => e.code === 'aborted');
      slow.release();
      await waitUntil(() => cache.snapshot().length === 1, 10_000, 'the background fetch');
      assert.equal(cache.snapshot()[0].leases, 0);
      cache.close();
    });

    it('the hard timeout kills the fetch, gives fetch_failed and leaves tmp empty', async () => {
      REF_LIMITS.fetchTimeoutMs = 100;
      const slow = slowRig();
      const cache = r.make({ run: slow.run });
      await rejectsWith(acquire(r, 'alpha', 'feature/a/b', false, cache), 'fetch_failed', /^fetching feature\/a\/b of acme\/alpha failed: git fetch timed out after \d+ s\.$/);
      assert.deepEqual(tmpEntries(r), []);
      assert.deepEqual(treeEntries(r), []);
      cache.close();
    });

    it('defaultRun really kills a process: TERM, then KILL after the grace', async () => {
      REF_LIMITS.killGraceMs = 100;
      const ctl = new AbortController();
      const t0 = Date.now();
      const p = defaultRun('sh', ['-c', 'trap "" TERM; sleep 30'], { env: { PATH: process.env.PATH! }, signal: ctl.signal });
      await sleep(100);
      ctl.abort();
      const res = await p;
      assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
      assert.notEqual(res.code, 0);
    });
  });

  it('9. busy past 2 running and 16 queued', async () => {
    const shas = manyShas(r.fx, 'alpha', 19);
    const waiting: Array<() => void> = [];
    let started = 0;
    const run: RunFn = async (cmd, args, o) => {
      if (!args.includes('fetch')) return defaultRun(cmd, args, o);
      started++;
      await new Promise<void>((res) => waiting.push(res));
      return defaultRun(cmd, args, o);
    };
    const cache = r.make({ run });
    const settled: Array<{ ok: RefLease } | { err: RefError }> = [];
    const calls = shas.map((s) => acquire(r, 'alpha', s, false, cache).then((l) => { const x = { ok: l }; settled.push(x); return x; }, (e: unknown) => { const x = { err: e as RefError }; settled.push(x); return x; }));
    await waitUntil(() => started === 2, 10_000, 'two fetches running');
    await waitUntil(() => settled.length === 1, 10_000, 'the 19th call to be told busy');
    await sleep(200);
    assert.equal(settled.length, 1, 'the other 18 are running or waiting');
    const first = settled[0] as { err: RefError };
    assert.equal(first.err.code, 'busy');
    assert.equal(first.err.message, 'busy: 2 refs are being fetched and 16 are waiting. Retry shortly.');
    while (settled.length < 19) { waiting.splice(0).forEach((w) => w()); await sleep(30); }
    const all = await Promise.all(calls);
    assert.equal(all.filter((x) => 'err' in x).length, 1);
    assert.equal(cache.snapshot().length, 18);
    for (const x of all) if ('ok' in x) x.ok.release();
    cache.close();
  });

  it('9b. disk_low (before any spawn), no_cache, no_credentials (before any spawn)', async () => {
    const low = r.make({ statfs: async () => ({ bavail: 1, bsize: 1 }) });
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b', false, low), 'disk_low', /^the ref cache is off for now: less than 5 GiB of disk is free\. Only the default branch is served\.$/);
    assert.equal(r.spawns.all.length, 0);

    const none = r.make({ dir: null });
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b', false, none), 'no_cache', /^"feature\/a\/b" is not the default branch of alpha \(main\), and this server serves only the default branch \(no ref cache configured\)\.$/);
    assert.equal((await acquire(r, 'alpha', 'main', false, none)).target.kind, 'default', 'the default branch needs no cache');

    const https = r.make({ serverUrl: 'https://github.com' });
    r.gh.calls.length = 0;
    await rejectsWith(acquire(r, 'alpha', 'feature/a/b', false, https), 'no_credentials');
    await rejectsWith(acquire(r, 'alpha', 'f'.repeat(40), false, https), 'no_credentials');
    assert.equal(r.spawns.all.length, 0);
    assert.equal(r.gh.calls.length, 0);
  });

  it('9c. a token goes to git only through the environment of an https fetch, and never into an error, a log or an argument', async () => {
    const seen: Array<{ args: string[]; env: Record<string, string> }> = [];
    const run: RunFn = async (_cmd, args, o) => {
      seen.push({ args, env: o.env });
      if (!args.includes('fetch')) return { code: 0, stdout: '', stderr: '' };
      const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
      return { code: 128, stdout: '', stderr: `fatal: unable to access: Authorization: Basic ${b64} ${TOKEN} Bearer ghs_abcdefghijklmnopqrstuv\nremote: Authentication failed` };
    };
    const creds = fakeCreds('token', TOKEN);
    const cache = r.make({ serverUrl: 'https://github.com', creds, run });
    let message = '';
    try { await acquire(r, 'alpha', 'f'.repeat(40), false, cache); } catch (e) { message = (e as RefError).message; }
    assert.match(message, /^fetching f{40} of acme\/alpha failed: /);
    const everything = [message, ...r.logs, ...seen.flatMap((s) => s.args)].join('\n');
    for (const secret of [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString('base64'), 'ghs_abcdef']) assert.ok(!everything.includes(secret), `leaked ${secret.slice(0, 8)}`);
    const f = seen.find((s) => s.args.includes('fetch'))!;
    assert.equal(f.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader');
    assert.equal(f.env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`);
    assert.equal(f.env.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(f.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(f.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(f.env.HOME, join(r.cacheDir, 'home'));
    assert.deepEqual(creds.invalidated, ['acme'], 'an authentication failure drops the cached token');
    // A file:// origin never gets the header.
    const local = r.make({ creds: fakeCreds('token', TOKEN), run });
    seen.length = 0;
    await acquire(r, 'alpha', 'e'.repeat(40), false, local).catch(() => {});
    for (const s of seen) assert.equal(s.env.GIT_CONFIG_COUNT, undefined);
  });

  it('10. start() wipes the leftovers of a previous run', async () => {
    mkdirSync(join(r.cacheDir, 'trees', 'x@y'), { recursive: true });
    mkdirSync(join(r.cacheDir, 'trees', 'z@y'), { recursive: true });
    mkdirSync(join(r.cacheDir, 'tmp', 'half.abc'), { recursive: true });
    writeFileSync(join(r.cacheDir, 'zoekt', 'r_7_v16.00000.zoekt'), 'x');
    const cache = r.make();
    await cache.start();
    assert.deepEqual(readdirSync(join(r.cacheDir, 'trees')), []);
    assert.deepEqual(readdirSync(join(r.cacheDir, 'tmp')), []);
    assert.deepEqual(readdirSync(join(r.cacheDir, 'zoekt')), []);
    assert.ok(existsSync(join(r.cacheDir, 'home')));
    assert.ok(r.logs.includes('[ref-cache] cleared 2 entries left by the previous run'), r.logs.join('\n'));
    assert.ok(r.logs.some((l) => /^\[ref-cache\] .+, at most \d+ MB$/.test(l)));
    cache.close();
  });

  it('logs one line per fetch, with a short SHA and no secret', async () => {
    (await acquire(r, 'alpha', 'feature/a/b')).release();
    assert.ok(r.logs.some((l) => /^\[ref-cache\] fetched acme\/alpha@[0-9a-f]{12} for "feature\/a\/b" \(\d+\.\d MB, [\d.]+ s\)$/.test(l)), r.logs.join('\n'));
  });
});

describe('RefCache with Zoekt', { skip: ZOEKT_SKIP_REASON }, () => {
  let r: Rig;
  let zoekt: ZoektServer;
  const removed: string[] = [];

  before(async () => {
    Object.assign(REF_LIMITS, SAVED);
    r = rig();
    mkdirSync(join(r.cacheDir, 'zoekt'), { recursive: true });
    zoekt = await startZoekt(join(r.cacheDir, 'zoekt'), 0, await freePort());
    r.cache = r.make({
      zoektAddr: zoekt.addr, zoektOn: true, zoektBin: ZOEKT_BIN.gitIndex!,
      rm: async (p) => { removed.push(p); rmSync(p, { recursive: true, force: true }); },
    });
    await r.cache.start();
  });
  after(async () => {
    r?.cache.close();
    await zoekt?.stop();
    Object.assign(REF_LIMITS, SAVED);
    if (r) rmSync(r.fx.tmp, { recursive: true, force: true });
  });

  const listed = async (): Promise<string[]> => {
    const c = new ZoektClient(zoekt.addr);
    try {
      const { repos } = decodeListResponse(await c.list(encodeListRequest(), { deadline: Date.now() + 5000, timeoutMs: 5000 }));
      return repos.map((x) => x.name).sort();
    } finally { c.close(); }
  };
  const find = async (lease: RefLease, pattern: string) => {
    const t = lease.target as { zoektFolder: string };
    // A fresh engine each time: ZoektGrep caches its repo list (re-read at most once a second).
    const g = new ZoektGrep({ addr: zoekt.addr, timeoutMs: 30_000 });
    try { return (await g.search({ pattern, repos: [t.zoektFolder] }, {})).files.map((f) => `${f.repo}:${f.path}`); } finally { g.close(); }
  };

  it('11a. the tree is indexed, listed by the ref web server, and searched on the ref engine', async () => {
    const { f1 } = r.fx.repos.get('alpha')!;
    const lease = await acquire(r, 'alpha', 'feature/a/b', true);
    const key = `alpha@${f1}`;
    assert.deepEqual(await listed(), [key]);
    assert.deepEqual(await find(lease, 'BRANCH_ONLY_TEXT'), [`${key}:branch-only.txt`]);
    assert.deepEqual(await find(lease, 'DEFAULT_ONLY_TEXT'), []);
    const idx = r.spawns.all.find((s) => s.cmd !== 'git')!;
    assert.deepEqual(idx.args.slice(0, 12), ['-allow_missing_branches', '-index', join(r.cacheDir, 'zoekt'), '-max_trigram_count', '20000', '-file_limit', '2097152', '-branches', 'HEAD', '-tenant_id', '1', '-repo_id']);
    assert.equal(idx.args[12], '1');
    assert.deepEqual(idx.args.slice(13), ['-shard_prefix_override', 'r_1', dirOf(lease)]);
    const snap = r.cache.snapshot()[0];
    assert.ok(snap.indexed && snap.bytes > 0);
    lease.release();
  });

  it('11b. a call that did not ask for the index never indexes; asking later indexes the existing tree', async () => {
    const before = r.spawns.zoekt;
    const l1 = await acquire(r, 'alpha', 'v1', false);
    assert.equal(r.spawns.zoekt, before);
    assert.equal(r.cache.snapshot().find((e) => e.key.endsWith(r.fx.repos.get('alpha')!.m1))!.indexed, false);
    const gitBefore = r.spawns.git;
    const l2 = await acquire(r, 'alpha', 'v1', true);
    assert.equal(r.spawns.git, gitBefore, 'no second fetch');
    assert.equal(r.spawns.zoekt, before + 1);
    assert.deepEqual(await find(l2, 'one'), [`alpha@${r.fx.repos.get('alpha')!.m1}:a.txt`]);
    l1.release(); l2.release();
  });

  it('11c. an index timeout gives index_failed (tree kept, shards removed), and the retry succeeds', async () => {
    REF_LIMITS.indexTimeoutMs = 200;
    let hung = 0;
    r.hook = (cmd, args, o) => {
      if (cmd === 'git' || hung > 0) return defaultRun(cmd, args, o);
      hung++;
      return new Promise((res) => o.signal?.addEventListener('abort', () => res({ code: null, stdout: '', stderr: '' }), { once: true }));
    };
    const cache = r.cache;
    const { same } = r.fx.repos.get('alpha')!;
    await rejectsWith(acquire(r, 'alpha', 'same', true, cache), 'index_failed', /^indexing same of alpha failed: zoekt-git-index timed out after \d+ s\. read_file and list_tree work at this ref; retry grep later\.$/);
    const kept = cache.snapshot().find((e) => e.key === `alpha@${same}`);
    assert.ok(kept && !kept.indexed && kept.leases === 0, 'the tree stays, unindexed, no lease held');
    assert.equal(existsSync(join(r.cacheDir, 'trees', `alpha@${same}`)), true);
    assert.ok(!(await listed()).includes(`alpha@${same}`));
    REF_LIMITS.indexTimeoutMs = SAVED.indexTimeoutMs;
    const lease = await acquire(r, 'alpha', 'same', true, cache);
    assert.ok((await listed()).includes(`alpha@${same}`));
    assert.deepEqual(await find(lease, 'DEFAULT_ONLY_TEXT'), [`alpha@${same}:default-only.txt`]);
    lease.release();
    r.hook = null;
  });

  it('11d. eviction deletes the shards before the tree, and the web server stops listing it', async () => {
    const snap = r.cache.snapshot();
    assert.ok(snap.length >= 2);
    removed.length = 0;
    r.cache.maxBytes = 0;
    await r.cache.evict();
    assert.deepEqual(r.cache.snapshot(), []);
    // Every shard file of an entry goes before that entry's tree (the repo id and the tree come from the index command).
    const indexed = r.spawns.all.filter((x) => x.cmd !== 'git').map((x) => ({ id: x.args[x.args.indexOf('-repo_id') + 1], dir: x.args[x.args.length - 1] }));
    let checked = 0;
    for (const { id, dir } of indexed) {
      const shards = removed.map((p, i) => [p, i] as const).filter(([p]) => p.startsWith(join(r.cacheDir, 'zoekt', `r_${id}_`)));
      if (shards.length === 0) continue; // an index run that failed: its shards were removed then
      const tree = removed.indexOf(dir);
      assert.ok(tree >= 0 && shards.every(([, i]) => i < tree), removed.join('\n'));
      checked++;
    }
    assert.ok(checked >= 2, `checked ${checked} indexed entries`);
    for (const p of removed) assert.ok(!existsSync(p));
    const until = Date.now() + 10_000;
    while ((await listed()).length > 0) {
      if (Date.now() > until) assert.fail(`still listed: ${(await listed()).join(', ')}`);
      await sleep(100);
    }
  });
});

// ----------------------------------------------------------------- ref-pool --

/** A RefStore the test controls: grants at once, holds until told, or fails. */
class ScriptedStore implements RefStore {
  mode: 'grant' | 'hold' | 'error' | 'crash' = 'grant';
  /** Holds ignore the abort signal (like a fetch that goes on), as RefCache's background work does. */
  ignoreAbort = false;
  active = 0;
  requests: Array<{ folder: string; ref: string; index: boolean; tree?: boolean; signal?: AbortSignal }> = [];
  private held: Array<() => void> = [];

  acquire(req: { root: string; folder: string; ref: string; index: boolean; tree?: boolean }, signal?: AbortSignal): Promise<RefLease> {
    this.requests.push({ folder: req.folder, ref: req.ref, index: req.index, tree: req.tree, signal });
    if (this.mode === 'error') return Promise.reject(new RefError('unknown_ref', `unknown ref "${req.ref}" in acme/${req.folder}`));
    if (this.mode === 'crash') return Promise.reject(new Error('boom'));
    const target: RefTarget = { kind: 'tree', folder: req.folder, commit: 'c'.repeat(40), dir: `/cache/trees/${req.folder}@${'c'.repeat(40)}`, zoektFolder: `${req.folder}@${'c'.repeat(40)}` };
    const grant = (): RefLease => {
      this.active++;
      let done = false;
      return { target, outcome: 'miss', release: () => { if (!done) { done = true; this.active--; } } };
    };
    if (this.mode === 'grant') return Promise.resolve(grant());
    return new Promise<RefLease>((resolve, reject) => {
      let live = true;
      this.held.push(() => { if (live) resolve(grant()); });
      if (!this.ignoreAbort) signal?.addEventListener('abort', () => { live = false; reject(abortError(signal)); }, { once: true });
    });
  }
  grantAll(): void { for (const h of this.held.splice(0)) h(); }
}

describe('ref-pool (a real cluster worker over IPC)', () => {
  const store = new ScriptedStore();
  type Msg = { type: string; n: number; ok?: boolean; code?: string; name?: string; message?: string; target?: RefTarget; outcome?: string };
  const inbox: Msg[] = [];
  const workers: Worker[] = [];
  let seq = 0;

  before(() => {
    cluster.setupPrimary({ exec: fileURLToPath(new URL('./_ref-pool-worker.js', import.meta.url)) });
    serveRefPool(store);
  });
  after(() => { for (const w of workers) { try { w.process.kill('SIGKILL'); } catch { /* gone */ } } });
  beforeEach(() => { store.mode = 'grant'; store.ignoreAbort = false; store.requests.length = 0; inbox.length = 0; });

  async function worker(): Promise<Worker> {
    const w = cluster.fork();
    workers.push(w);
    w.on('message', (m: Msg) => inbox.push(m));
    await waitUntil(() => inbox.some((m) => m.type === 'test:online'), 20_000, 'the worker to start');
    inbox.length = 0;
    return w;
  }
  const ask = (w: Worker, ref = 'dev', index = true, tree?: boolean): number => {
    const n = ++seq;
    w.send({ type: 'test:acquire', n, req: { root: '/root', folder: 'alpha', ref, index, ...(tree ? { tree } : {}) } });
    return n;
  };
  const result = async (n: number): Promise<Msg> => {
    await waitUntil(() => inbox.some((m) => m.type === 'test:result' && m.n === n), 10_000, `result ${n}`);
    return inbox.find((m) => m.type === 'test:result' && m.n === n)!;
  };

  it('a worker gets a lease through the primary and release() gives it back (twice is harmless)', async () => {
    const w = await worker();
    const n = ask(w, 'feature/x', true);
    const got = await result(n);
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.target!.kind, 'tree');
    assert.equal((got.target as { zoektFolder: string }).zoektFolder, `alpha@${'c'.repeat(40)}`);
    assert.equal(got.outcome, 'miss');
    assert.equal(store.active, 1);
    assert.deepEqual(store.requests.map((q) => [q.folder, q.ref, q.index]), [['alpha', 'feature/x', true]]);
    w.send({ type: 'test:release', n });
    await waitUntil(() => store.active === 0, 5000, 'the lease to be released');
  });

  it('the tree flag reaches the primary', async () => {
    const w = await worker();
    const n = ask(w, 'main', true, true);
    assert.equal((await result(n)).ok, true);
    assert.deepEqual(store.requests.map((q) => [q.ref, q.tree]), [['main', true]]);
    w.send({ type: 'test:release', n });
    await waitUntil(() => store.active === 0, 5000, 'the lease to be released');
  });

  it('errors reach the worker as RefError with the same code and message', async () => {
    const w = await worker();
    store.mode = 'error';
    const e1 = await result(ask(w, 'nope'));
    assert.deepEqual([e1.ok, e1.name, e1.code, e1.message], [false, 'RefError', 'unknown_ref', 'unknown ref "nope" in acme/alpha']);
    store.mode = 'crash';
    const e2 = await result(ask(w));
    assert.deepEqual([e2.ok, e2.code, e2.message], [false, 'fetch_failed', 'internal error: boom']);
  });

  it('a worker that exits frees every lease it held, and the one it was waiting for', async () => {
    const w = await worker();
    for (let i = 0; i < 3; i++) assert.equal((await result(ask(w, `r${i}`))).ok, true);
    assert.equal(store.active, 3);
    store.mode = 'hold';
    ask(w, 'slow');
    await waitUntil(() => store.requests.some((q) => q.ref === 'slow'), 5000, 'the held request');
    const held = store.requests.find((q) => q.ref === 'slow')!;
    w.process.kill('SIGKILL');
    await waitUntil(() => store.active === 0, 10_000, 'the dead worker leases to be freed');
    await waitUntil(() => held.signal!.aborted, 5000, 'the waiting request to be abandoned');
    store.grantAll(); // nothing is waiting for it any more
    await sleep(50);
    assert.equal(store.active, 0);
  });

  it('an abort while waiting leaves the wait (aborted at the worker); a lease granted later is released at once', async () => {
    const w = await worker();
    store.mode = 'hold';
    store.ignoreAbort = true; // the fetch goes on after the caller left
    const n = ask(w, 'slow');
    await waitUntil(() => store.requests.some((q) => q.ref === 'slow'), 5000, 'the held request');
    w.send({ type: 'test:abort', n });
    const got = await result(n);
    assert.deepEqual([got.ok, got.code], [false, 'aborted']);
    await waitUntil(() => store.requests[0].signal!.aborted, 5000, 'the primary to be told');
    store.grantAll();
    await sleep(100);
    assert.equal(store.active, 0, 'nobody holds the late lease');
    // The worker is still usable.
    store.mode = 'grant';
    const ok = await result(ask(w, 'again'));
    assert.equal(ok.ok, true);
    assert.equal(store.active, 1);
    w.send({ type: 'test:release', n: ok.n });
    await waitUntil(() => store.active === 0, 5000, 'release');
  });
});
