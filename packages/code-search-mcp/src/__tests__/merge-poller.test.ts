/**
 * fresh/poller.ts against the fake GitHub (POST /graphql, the fixture's
 * shapes) and real git origins: listing and paging, the budget and back-off
 * rules on a fake clock, every repo state, the lock and
 * compare-and-swap, crash recovery, secrets, and (seeded, PROPERTY_SEED reruns
 * one) the poller and the clone-update CLI racing on the same repos.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { GITHUB_LIMITS, GitHubClient } from '../github/client.js';
import { credentialsFromEnv, type GitHubCredentials } from '../github/credentials.js';
import { runNice, type RunFn } from '../git-exec.js';
import { FRESH_LIMITS, cloneUpdateMain, convertLayout, readHead, tryLock, versionSeen } from '../fresh/clone-versions.js';
import { MergePoller, type PollerOptions } from '../fresh/poller.js';
import { graphqlShapes, startFakeGitHub, type FakeGitHub, type FakeGraphRepo } from './_github-fake.js';
import { cloneInto, commitPush, diffDigest, digest, head, makeOrigin, serverUrlOf, write, type Origin } from './_fresh-fixture.js';
import { tmp } from './_harness.js';
import { git, propertySeed, rng } from './_zoekt.js';

const DEFAULT_FRESH = { ...FRESH_LIMITS };
const DEFAULT_GH = { ...GITHUB_LIMITS };
let fake: FakeGitHub;
let dir: string;
let root: string;
let clock = 0;
const now = (): number => clock;
let logs: string[] = [];
let swapsMarked = 0;
let keyFile = '';

before(async () => {
  fake = await startFakeGitHub();
  dir = tmp('mp-');
  keyFile = join(dir, 'app.pem');
  writeFileSync(keyFile, fake.privateKeyPem);
});
after(async () => { await fake.close(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  Object.assign(FRESH_LIMITS, DEFAULT_FRESH);
  Object.assign(GITHUB_LIMITS, DEFAULT_GH, { retry5xxOnceAfterMs: 0 });
  versionSeen.clear();
  for (const d of ['root', 'origins', 'work']) rmSync(join(dir, d), { recursive: true, force: true });
  root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  clock = Date.parse('2026-12-12T10:00:00Z');
  fake.now = now;
  fake.calls.length = 0;
  fake.tokens.length = 0;
  fake.acceptedTokens = new Set(['ghp_static']);
  fake.installations = new Map([['acme', 111], ['Other', 222]]);
  fake.intercept = undefined;
  fake.rate = { remaining: 4999, reset: Math.floor(clock / 1000) + 3600 };
  fake.graph.orgs = new Map();
  fake.graph.pageSize = 100;
  fake.graph.cost = 1;
  fake.graph.limit = 5000;
  fake.graph.used = 0;
  fake.graph.resetAt = clock + 3_600_000;
  fake.graph.inject = [];
  fake.graph.onPage = undefined;
  fake.graph.calls = [];
  logs = [];
  swapsMarked = 0;
});

const staticCreds = (): GitHubCredentials => credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' });
const appCreds = (): GitHubCredentials => credentialsFromEnv({
  GITHUB_APP_ID: '12345', GITHUB_APP_INSTALLATION_ID: '111', GITHUB_APP_PRIVATE_KEY_FILE: keyFile, GITHUB_API_URL: fake.url,
}, { now, log: (l) => logs.push(l) });

function poller(over: Partial<PollerOptions> = {}, creds: GitHubCredentials = staticCreds()): MergePoller {
  return new MergePoller({
    root, orgs: ['acme'], intervalS: 120,
    client: new GitHubClient(creds, { apiUrl: fake.url, now }),
    creds, serverUrl: serverUrlOf(dir), zoekt: null,
    isIndexing: () => false, onSwap: () => { swapsMarked++; },
    now, sleep: async () => {}, log: (l) => logs.push(l),
    ...over,
  });
}

/** Origins + converted clones for `names` in `org`; the fake lists them at their current origin HEAD. */
async function repos(names: string[], org = 'acme', opts: { folder?: (n: string) => string } = {}): Promise<Map<string, Origin>> {
  const out = new Map<string, Origin>();
  for (const n of names) {
    const o = makeOrigin(dir, org, n);
    cloneInto(root, opts.folder?.(n) ?? n, o);
    out.set(n, o);
  }
  await convertLayout(root);
  return out;
}
function list(org: string, entries: FakeGraphRepo[]): void { fake.graph.orgs.set(org, entries); }
const listed = (os: Map<string, Origin>, extra: Partial<FakeGraphRepo> = {}): FakeGraphRepo[] =>
  [...os.values()].map((o) => ({ name: o.repo, oid: head(o.work), ...extra }));

describe('listing and budget', () => {
  it('pages through 3 pages by cursor, counting 1 point per page', async () => {
    const os = await repos(['a', 'b', 'c', 'd', 'e']);
    fake.graph.pageSize = 2;
    list('acme', listed(os));
    const p = poller();
    const r = await p.cycle('acme');
    assert.equal(r.outcome, 'ok');
    assert.equal(r.pages, 3);
    assert.deepEqual(fake.graph.calls.map((c) => c.after === null ? null : Buffer.from(c.after, 'base64').toString()), [null, 'cursor:v2:2', 'cursor:v2:4']);
    assert.equal((p.status().orgs as any).acme.pointsUsed, 3);
    assert.equal(r.counts.same, 5);
    assert.equal(r.delayMs, 120_000);
    // The request is the documented query, with the org's token, as graphql.
    const call = fake.calls.find((c) => c.url === '/graphql')!;
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.authorization, 'Bearer ghp_static');
    assert.equal(JSON.parse(call.body).query, graphqlShapes().query);
  });

  it('slows down at 50% and 25% remaining, pauses at 10% until the reset', async () => {
    await repos(['a']);
    list('acme', [{ name: 'a', oid: head(join(root, 'a')) }]);
    const cases: Array<[number, number | 'pause']> = [[2400, 120_000], [2501, 240_000], [3751, 480_000], [4501, 'pause']];
    for (const [usedBefore, want] of cases) {
      fake.graph.used = usedBefore;
      const p = poller();
      const r = await p.cycle('acme');
      if (want === 'pause') {
        assert.equal(r.outcome, 'paused');
        assert.equal(r.delayMs, fake.graph.resetAt + 5_000 - clock);
        // Until then, no call.
        const calls = fake.graph.calls.length;
        clock += 60_000;
        assert.equal((await p.cycle('acme')).outcome, 'paused');
        assert.equal(fake.graph.calls.length, calls);
        clock -= 60_000;
      } else assert.equal(r.delayMs, want, `used ${usedBefore}`);
    }
  });

  it('pauses when fewer points remain than 3 full listings', async () => {
    await repos(['a']);
    list('acme', [{ name: 'a', oid: head(join(root, 'a')) }]);
    GITHUB_LIMITS.minRemaining = 0; // the client's floor would stop the call first at this small limit
    fake.graph.limit = 100;
    fake.graph.cost = 5;
    fake.graph.used = 70; // 25 left after this page, < 3 x 5? no: 25 >= 15
    const p = poller();
    assert.equal((await p.cycle('acme')).delayMs, 240_000);
    fake.graph.used = 81; // 14 left after the page: < 3 x 5
    assert.equal((await p.cycle('acme')).outcome, 'paused');
  });

  it('the poller stops at 15% of the limit spent by itself in the window', async () => {
    const os = await repos(['a', 'b', 'c', 'd', 'e']);
    GITHUB_LIMITS.minRemaining = 0;
    fake.graph.pageSize = 1;
    fake.graph.limit = 20;
    list('acme', listed(os));
    const r = await poller().cycle('acme');
    assert.equal(r.pages, 3);
    assert.equal(r.outcome, 'paused');
    assert.equal(r.delayMs, fake.graph.resetAt + 5_000 - clock);
  });

  it('RATE_LIMITED (200 and 403 forms) waits to the reset', async () => {
    await repos(['a']);
    list('acme', [{ name: 'a', oid: head(join(root, 'a')) }]);
    for (const shape of ['rateLimited200', 'rateLimited403'] as const) {
      fake.graph.inject = [shape];
      const p = poller();
      const r = await p.cycle('acme');
      assert.equal(r.outcome, 'rate_limited');
      assert.equal(r.delayMs, fake.graph.resetAt + 5_000 - clock);
      assert.equal((p.status().orgs as any).acme.failures, 0);
    }
  });

  it('secondary limit: retry-after (or 60 s) and then the back-off', async () => {
    await repos(['a']);
    list('acme', [{ name: 'a', oid: head(join(root, 'a')) }]);
    const shape = graphqlShapes().secondaryLimit;
    fake.graph.inject = [{ status: 403, headers: { ...shape.headers, 'retry-after': '30' }, body: shape.body }];
    const p = poller();
    let r = await p.cycle('acme');
    assert.equal(r.outcome, 'secondary_rate_limited');
    assert.equal(r.delayMs, 30_000 + 120_000);
    fake.graph.inject = ['secondaryLimitNoRetryAfter'];
    r = await p.cycle('acme');
    assert.equal(r.delayMs, 60_000 + 240_000);
  });

  it('5xx is retried once, then the back-off doubles from 120 s to a 30 min cap; success resets it', async () => {
    await repos(['a']);
    list('acme', [{ name: 'a', oid: head(join(root, 'a')) }]);
    const p = poller();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      fake.graph.inject = ['serverError', 'serverError'];
      const before = fake.graph.calls.length;
      const r = await p.cycle('acme');
      assert.equal(r.outcome, 'failed');
      assert.equal(fake.graph.calls.length - before, 2, 'one retry');
      delays.push(r.delayMs / 1000);
    }
    assert.deepEqual(delays, [120, 240, 480, 960, 1800, 1800]);
    fake.graph.inject = ['serverError'];
    const r = await p.cycle('acme');
    assert.equal(r.outcome, 'ok', 'one 5xx then a good answer');
    assert.equal(r.delayMs, 120_000);
  });

  it('401 re-mints the App token and succeeds; a token expiring between pages is re-minted and the cycle completes', async () => {
    const os = await repos(['a', 'b', 'c']);
    fake.graph.pageSize = 1;
    list('acme', listed(os));
    const creds = appCreds();
    const p = poller({}, creds);
    assert.equal((await p.cycle('acme')).outcome, 'ok');
    const minted = fake.tokens.length;
    fake.revokeAll();
    assert.equal((await p.cycle('acme')).outcome, 'ok');
    assert.equal(fake.tokens.length, 1, 're-minted once after the 401');
    fake.graph.onPage = (page) => { if (page === 0) fake.revokeAll(); };
    const r = await p.cycle('acme');
    assert.equal(r.outcome, 'ok');
    assert.equal(r.pages, 3);
    assert.ok(minted >= 1);
  });

  it('NOT_FOUND organization: skipped with one warning per hour, no back-off', async () => {
    const p = poller({ orgs: ['nope'] });
    let r = await p.cycle('nope');
    assert.equal(r.outcome, 'org_not_found');
    assert.equal(r.delayMs, 120_000);
    await p.cycle('nope');
    assert.equal(logs.filter((l) => l.includes('WARN: nope')).length, 1);
    clock += 3_600_000;
    r = await p.cycle('nope');
    assert.equal(logs.filter((l) => l.includes('WARN: nope')).length, 2);
  });

  it('one org failing does not stop the other; nodes of pages that succeeded are used', async () => {
    const d = await repos(['a', 'b', 'c', 'd']);
    const other = makeOrigin(dir, 'Other', 'x');
    cloneInto(root, 'x', other);
    await convertLayout(root);
    fake.graph.pageSize = 2;
    const newA = commitPush(d.get('a')!, { 'a.txt': 'new\n' });
    const newX = commitPush(other, { 'a.txt': 'new x\n' });
    list('acme', listed(d));
    list('Other', [{ name: 'x', oid: newX }]);
    fake.graph.onPage = (page, org) => { if (org === 'acme' && page === 0) fake.graph.inject.push('serverError', 'serverError'); };
    const p = poller({ orgs: ['acme', 'Other'] });
    const r1 = await p.cycle('acme');
    assert.equal(r1.outcome, 'failed');
    assert.equal(r1.pages, 1);
    assert.deepEqual(r1.swapped, ['a']);
    assert.equal(head(join(root, 'a')), newA);
    fake.graph.onPage = undefined;
    const r2 = await p.cycle('Other');
    assert.equal(r2.outcome, 'ok');
    assert.equal(head(join(root, 'x')), newX);
  });
});

describe('repo states', () => {
  it('created (pending_sync, nothing cloned), renamed, deleted, archived, no default branch, empty', async () => {
    const os = await repos(['old', 'deleted', 'arch']);
    const archOid = commitPush(os.get('arch')!, { 'a.txt': 'archived change\n' });
    const oldHead = head(join(root, 'old'));
    const delHead = head(join(root, 'deleted'));
    list('acme', [
      { name: 'brand-new', oid: 'a'.repeat(40) },
      { name: 'renamed', oid: 'b'.repeat(40) },
      { name: 'arch', oid: archOid, archived: true },
      { name: 'nobranch', oid: null },
      { name: 'void', oid: null, empty: true },
    ]);
    const r = await poller().cycle('acme');
    assert.equal(r.outcome, 'ok');
    assert.deepEqual(r.counts, { pending_sync: 2, skipped_archived: 1, skipped_no_default_branch: 1, skipped_empty: 1 });
    assert.deepEqual(readdirSync(root).filter((n) => !n.startsWith('.')).sort(), ['arch', 'deleted', 'old']);
    assert.equal(head(join(root, 'old')), oldHead);
    assert.equal(head(join(root, 'deleted')), delHead);
    assert.notEqual(head(join(root, 'arch')), archOid);
    assert.equal(swapsMarked, 0);
  });

  it('a merge is swapped in: HEAD = oid, the semantic index is marked dirty, a log line per swap', async () => {
    const os = await repos(['app']);
    const old = head(join(root, 'app'));
    const oid = commitPush(os.get('app')!, { 'a.txt': 'merged\n' });
    list('acme', [{ name: 'app', oid, pushedAt: '2026-12-12T09:59:00Z' }]);
    const r = await poller().cycle('acme');
    assert.deepEqual(r.swapped, ['app']);
    assert.equal(head(join(root, 'app')), oid);
    assert.equal(swapsMarked, 1);
    assert.match(readlinkSync(join(root, 'app')), /^\.versions\/app\/2-[0-9a-f]{12}$/);
    const line = logs.find((l) => l.startsWith('[poller] app '))!;
    assert.match(line, new RegExp(`^\\[poller\\] app ${old.slice(0, 12)} -> ${oid.slice(0, 12)} pushed 2026-12-12T09:59:00Z seen 2026-12-12T10:00:00.000Z visible 2026-12-12T10:00:00.000Z \\(fetch [\\d.]+, copy [\\d.]+, zoekt [\\d.]+\\)$`));
    assert.deepEqual(readdirSync(join(root, '.locks')), []);
  });

  it('force-push to an unrelated commit is swapped; a renamed default branch is followed', async () => {
    const os = await repos(['app']);
    const o = os.get('app')!;
    git(o.work, 'checkout', '-q', '--orphan', 'trunk');
    git(o.work, 'rm', '-q', '-rf', '.');
    const oid = commitPush(o, { 'other.txt': 'unrelated\n' });
    list('acme', [{ name: 'app', oid, branch: 'trunk' }]);
    await poller().cycle('acme');
    assert.equal(head(join(root, 'app')), oid);
    assert.equal((await readHead(join(root, 'app')))?.branch, 'trunk');
    // Force-push an unrelated commit onto main.
    git(o.work, 'checkout', '-q', '--orphan', 'other');
    git(o.work, 'rm', '-q', '-rf', '.');
    write(o.work, { 'forced.txt': 'forced\n' });
    git(o.work, 'add', '-A');
    git(o.work, 'commit', '-q', '-m', 'forced');
    git(o.work, 'push', '-q', '--force', 'origin', 'HEAD:main');
    const forced = head(o.work);
    list('acme', [{ name: 'app', oid: forced, branch: 'main' }]);
    await poller().cycle('acme');
    assert.equal(head(join(root, 'app')), forced);
    assert.equal((await readHead(join(root, 'app')))?.branch, 'main');
  });

  it('a merge landing during the fetch: the polled commit is swapped, the next cycle catches up', async () => {
    const os = await repos(['app']);
    const o = os.get('app')!;
    const first = commitPush(o, { 'a.txt': 'first\n' });
    list('acme', [{ name: 'app', oid: first }]);
    let second = '';
    const p = poller({ hooks: { afterCopy: () => { if (!second) second = commitPush(o, { 'a.txt': 'second\n' }); } } });
    await p.cycle('acme');
    assert.equal(head(join(root, 'app')), first);
    list('acme', [{ name: 'app', oid: second }]);
    await p.cycle('acme');
    assert.equal(head(join(root, 'app')), second);
  });

  it('an <org>__<repo> clash folder is found by its origin slug', async () => {
    const os = await repos(['app'], 'Other', { folder: (n) => `Other__${n}` });
    const oid = commitPush(os.get('app')!, { 'a.txt': 'other org\n' });
    list('Other', [{ name: 'app', oid }]);
    const r = await poller({ orgs: ['Other'] }).cycle('Other');
    assert.deepEqual(r.swapped, ['Other__app']);
    assert.equal(head(join(root, 'Other__app')), oid);
  });
});

describe('lock and compare-and-swap', () => {
  it('a repo locked by the sync is skipped, and done the next cycle', async () => {
    const os = await repos(['app']);
    const oid = commitPush(os.get('app')!, { 'a.txt': 'x\n' });
    list('acme', [{ name: 'app', oid }]);
    const lock = await tryLock(root, 'app', 'sync', now);
    const p = poller();
    assert.deepEqual((await p.cycle('acme')).swapped, []);
    assert.notEqual(head(join(root, 'app')), oid);
    await lock!.release();
    assert.deepEqual((await p.cycle('acme')).swapped, ['app']);
    assert.equal(head(join(root, 'app')), oid);
  });

  it('a stale lock (older than 15 min) is removed and the repo updated', async () => {
    const os = await repos(['app']);
    const oid = commitPush(os.get('app')!, { 'a.txt': 'x\n' });
    list('acme', [{ name: 'app', oid }]);
    mkdirSync(join(root, '.locks', 'app'), { recursive: true });
    writeFileSync(join(root, '.locks', 'app', 'owner'), `sync 1 ${new Date(clock - FRESH_LIMITS.lockStaleMs - 1).toISOString()}\n`);
    assert.deepEqual((await poller().cycle('acme')).swapped, ['app']);
    assert.ok(!existsSync(join(root, '.locks', 'app')));
  });

  it('compare-and-swap: when the sync moved HEAD after the poller compared, the repo is skipped', async () => {
    const os = await repos(['app']);
    const o = os.get('app')!;
    const polled = commitPush(o, { 'a.txt': 'polled\n' });
    list('acme', [{ name: 'app', oid: polled }]);
    const newer = commitPush(o, { 'a.txt': 'newer\n' });
    const indexDir = join(dir, 'zoekt-none');
    mkdirSync(indexDir, { recursive: true });
    let synced = false;
    const p = poller({
      zoekt: { indexDir, addr: '127.0.0.1:1', fileLimit: 1, bin: 'zoekt-git-index' },
      // Called after the poller read the clones and before it takes the lock: the sync runs here.
      listZoekt: async () => {
        if (!synced) {
          synced = true;
          const out: string[] = [];
          await cloneUpdateMain(['--root', root], { stdin: Readable.from(['app\n']), out: (l) => out.push(l), env: { PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir) } });
          assert.deepEqual(out, ['app\tadvanced']);
        }
        return [];
      },
    });
    const r = await p.cycle('acme');
    assert.deepEqual(r.swapped, []);
    assert.equal(head(join(root, 'app')), newer, 'the poller never moved the clone back');
    assert.equal(swapsMarked, 0);
  });
});

describe('crash recovery', () => {
  const hang = (reached: () => void) => () => { reached(); return new Promise<void>(() => {}); };

  it('killed between copy and swap: on restart the link is valid, tmp-* and the lock are gone, the next cycle swaps', async () => {
    const os = await repos(['app']);
    const old = realpathSync(join(root, 'app'));
    const oid = commitPush(os.get('app')!, { 'a.txt': 'x\n' });
    list('acme', [{ name: 'app', oid }]);
    let reached!: () => void;
    const at = new Promise<void>((r) => { reached = r; });
    void poller({ hooks: { afterCopy: hang(reached) } }).cycle('acme');
    await at;
    assert.ok(readdirSync(join(root, '.versions', 'app')).some((n) => n.startsWith('tmp-')));
    assert.ok(existsSync(join(root, '.locks', 'app')));
    const p2 = poller();
    await p2.startup();
    assert.equal(realpathSync(join(root, 'app')), old);
    assert.ok(!readdirSync(join(root, '.versions', 'app')).some((n) => n.startsWith('tmp-')));
    assert.ok(!existsSync(join(root, '.locks', 'app')));
    assert.deepEqual((await p2.cycle('acme')).swapped, ['app']);
    assert.equal(head(join(root, 'app')), oid);
  });

  it('killed between swap and Zoekt: on restart the link is the new version and the repo is re-indexed next cycle', async () => {
    const os = await repos(['app']);
    const oid = commitPush(os.get('app')!, { 'a.txt': 'x\n' });
    list('acme', [{ name: 'app', oid }]);
    const indexDir = join(dir, 'zoekt');
    mkdirSync(indexDir, { recursive: true });
    writeFileSync(join(indexDir, 'repos.tsv'), 'app\t7\tdeadbeef\t2097152\n');
    const served = new Map<string, string>([['app', 'old']]);
    const zoektRuns: string[][] = [];
    const run: RunFn = async (cmd, args, o) => {
      if (cmd === 'stub-zoekt-git-index') {
        zoektRuns.push(args);
        served.set('app', head(args[args.length - 1]));
        return { code: 0, stdout: '', stderr: '' };
      }
      return runNice(cmd, args, o);
    };
    const zoekt = { indexDir, addr: '127.0.0.1:1', fileLimit: 2097152, bin: 'stub-zoekt-git-index' };
    const listZoekt = async () => [...served].map(([folder, commit]) => ({ name: `github.com/acme/${folder}`, source: join(root, folder), commit }));
    let reached!: () => void;
    const at = new Promise<void>((r) => { reached = r; });
    void poller({ zoekt, run, listZoekt, hooks: { afterSwap: hang(reached) } }).cycle('acme');
    await at;
    assert.equal(head(join(root, 'app')), oid);
    assert.equal(zoektRuns.length, 0);
    const p2 = poller({ zoekt, run, listZoekt });
    await p2.startup();
    assert.ok(!existsSync(join(root, '.locks', 'app')));
    const r = await p2.cycle('acme');
    assert.equal(r.counts.reindex, 1);
    assert.equal(zoektRuns.length, 1);
    assert.deepEqual(zoektRuns[0].slice(0, 15), ['-allow_missing_branches', '-index', indexDir, '-max_trigram_count', '20000', '-file_limit', '2097152',
      '-branches', 'refs/heads/main', '-tenant_id', '1', '-repo_id', '7', '-shard_prefix_override', '1_7']);
    assert.equal(zoektRuns[0][15], join(root, 'app'), 'indexed on the link path');
    assert.equal(served.get('app'), oid);
    assert.equal(swapsMarked, 1);
    assert.match(logs.find((l) => l.startsWith('[poller] app ') && l.includes('[re-index]'))!, /visible 2026-12-12T10:00:00.000Z/);
  });
});

describe('secrets', () => {
  it('the token never reaches a log line or an error', async () => {
    const os = await repos(['app']);
    const oid = commitPush(os.get('app')!, { 'a.txt': 'x\n' });
    list('acme', [{ name: 'app', oid }]);
    const creds = appCreds();
    let token = '';
    const run: RunFn = async (cmd, args, o) => {
      if (cmd === 'git' && args.includes('fetch')) {
        token = (await creds.tokenFor('acme'))!.token;
        const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
        return { code: 128, stdout: '', stderr: `fatal: unable to access 'https://x-access-token:${token}@github.com/acme/app.git/': 403 ${token} Authorization: Basic ${b64}` };
      }
      return runNice(cmd, args, o);
    };
    const p = poller({ serverUrl: 'https://github.invalid', run }, creds);
    await p.cycle('acme');
    fake.graph.inject = [{ status: 500, body: { message: `oops ${'ghs_' + 'LEAKED123'} Bearer abc.def` } }, { status: 500, body: { message: `again ghs_LEAKED123` } }];
    await p.cycle('acme');
    assert.ok(token.startsWith('ghs_'));
    const all = logs.join('\n');
    assert.ok(!all.includes(token), all);
    assert.ok(!all.includes(Buffer.from(`x-access-token:${token}`).toString('base64')));
    assert.doesNotMatch(all, /LEAKED123|abc\.def/);
    assert.match(all, /updating app to [0-9a-f]{12} failed/);
  });
});

describe('concurrency (seeded)', () => {
  it('the poller and the clone-update CLI on the same repos while merges land: final HEADs = origins, no lock left, retired versions unchanged, versions only move forward', async (t) => {
    const seed = propertySeed();
    t.diagnostic(`seed ${seed}`);
    const r = rng(seed);
    try {
      const os = await repos(['r0', 'r1', 'r2', 'r3', 'r4']);
      const names = [...os.keys()];
      FRESH_LIMITS.fetchConcurrency = 3;
      const realClock = (): number => Date.now();
      const p = poller({ now: realClock });
      const seen = new Map<string, number[]>(names.map((n) => [n, []]));
      const snapshots: Array<{ path: string; digest: Map<string, string> }> = [];
      let stop = false;
      const sampler = (async () => {
        while (!stop) {
          for (const n of names) {
            let target: string;
            try { target = readlinkSync(join(root, n)); } catch { continue; } // a sample missed mid-switch (macOS)
            const v = Number(/\/(\d+)-[0-9a-f]{12}$/.exec(target)![1]);
            const s = seen.get(n)!;
            if (s[s.length - 1] !== v) {
              s.push(v);
              const path = join(root, '.versions', n, target.split('/').pop()!);
              snapshots.push({ path, digest: digest(path) });
            }
          }
          await new Promise((res) => setTimeout(res, 1 + Math.floor(r() * 5)));
        }
      })();
      const env = { PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir) };
      for (let round = 0; round < 6; round++) {
        for (const n of names) if (r() < 0.6) commitPush(os.get(n)!, { [`f${round}.txt`]: `${seed} ${round} ${r()}\n`, 'a.txt': `${round}\n` });
        list('acme', listed(os));
        const work: Array<Promise<unknown>> = [p.cycle('acme')];
        if (r() < 0.7) {
          const subset = names.filter(() => r() < 0.7);
          work.push(cloneUpdateMain(['--root', root, '--concurrency', String(1 + Math.floor(r() * 4))], { stdin: Readable.from([subset.join('\n') + '\n']), out: () => {}, env }));
        }
        if (r() < 0.5) commitPush(os.get(names[Math.floor(r() * names.length)])!, { 'late.txt': `${round}\n` });
        await Promise.all(work);
      }
      // Converge: one more listing of the origins' heads.
      list('acme', listed(os));
      await p.cycle('acme');
      stop = true;
      await sampler;
      for (const n of names) assert.equal(head(join(root, n)), head(os.get(n)!.work), `${n} converged`);
      assert.deepEqual(readdirSync(join(root, '.locks')), [], 'no lock left');
      for (const [n, s] of seen) for (let i = 1; i < s.length; i++) assert.ok(s[i] > s[i - 1], `${n} went back: ${s.join(',')}`);
      for (const snap of snapshots) if (existsSync(snap.path)) assert.deepEqual(diffDigest(snap.digest, digest(snap.path)), [], `${snap.path} changed`);
      assert.deepEqual(logs.filter((l) => /WARN/.test(l)), []);
    } catch (e) {
      (e as Error).message = `[concurrency seed ${seed}] ${(e as Error).message}`;
      throw e;
    }
  });
});
