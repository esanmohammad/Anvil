/**
 * github/client.ts against the fake GitHub: ref resolution and its URL forms,
 * commit pages and paging, every error class, retries, the budget floor, the
 * page cache, and that a token never reaches an error message.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GITHUB_LIMITS, GitHubClient, GitHubError, scrub, validRef } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { history, startFakeGitHub, type FakeGitHub } from './_github-fake.js';
import { tmp } from './_harness.js';

let fake: FakeGitHub;
let clock = 0;
const now = (): number => clock;
const DEFAULTS = { ...GITHUB_LIMITS };

const tokenClient = (): GitHubClient => new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url, now });
const code = (p: Promise<unknown>, c: string): Promise<GitHubError> => p.then(
  () => { throw new Error(`expected ${c}`); },
  (e: GitHubError) => { assert.ok(e instanceof GitHubError, String(e)); assert.equal(e.code, c, e.message); return e; });

before(async () => { fake = await startFakeGitHub(); });
after(async () => { await fake.close(); });
beforeEach(() => {
  Object.assign(GITHUB_LIMITS, DEFAULTS, { retry5xxOnceAfterMs: 0 });
  clock = Date.parse('2026-12-11T10:00:00Z');
  fake.calls.length = 0;
  fake.tokens.length = 0;
  fake.acceptedTokens = new Set(['ghp_static']);
  fake.intercept = undefined;
  fake.delayMs = 0;
  fake.rate = { remaining: 4999, reset: Math.floor(clock / 1000) + 3600 };
  const commits = history(250);
  fake.repos = new Map([
    ['acme/app', { commits, refs: { main: commits[0].sha, 'feature/a/b': commits[5].sha, 'odd#name': commits[6].sha, 'v1': commits[9].sha } }],
    ['acme/empty', { commits: [], refs: {}, empty: true }],
  ]);
});
const app = (): ReturnType<typeof history> => fake.repos.get('acme/app')!.commits;

describe('resolveRef', () => {
  it('200 gives the lower-cased SHA, with the sha media type and the bearer token', async () => {
    fake.repos.get('acme/app')!.refs.main = app()[0].sha.toUpperCase();
    const got = await tokenClient().resolveRef('acme', 'app', 'main');
    assert.equal(got, app()[0].sha);
    assert.equal(fake.calls[0].headers.accept, 'application/vnd.github.sha');
    assert.equal(fake.calls[0].headers.authorization, 'Bearer ghp_static');
  });

  it('422 is unknown_ref, 404 not_found, 409 empty_repo', async () => {
    await code(tokenClient().resolveRef('acme', 'app', 'nope'), 'unknown_ref');
    await code(tokenClient().resolveRef('acme', 'gone', 'main'), 'not_found');
    await code(tokenClient().resolveRef('acme', 'empty', 'main'), 'empty_repo');
  });

  it('refs/heads/X is sent as heads/X and refs/tags/X as tags/X; a short SHA resolves', async () => {
    const c = tokenClient();
    await c.resolveRef('acme', 'app', 'refs/heads/feature/a/b');
    await c.resolveRef('acme', 'app', 'refs/tags/v1');
    assert.deepEqual(fake.calls.map((x) => x.url), ['/repos/acme/app/commits/heads/feature/a/b', '/repos/acme/app/commits/tags/v1']);
    assert.equal(await c.resolveRef('acme', 'app', app()[3].sha.slice(0, 7)), app()[3].sha);
  });

  it('a name with slashes and # is encoded per segment', async () => {
    assert.equal(await tokenClient().resolveRef('acme', 'app', 'odd#name'), app()[6].sha);
    assert.equal(fake.calls[0].url, '/repos/acme/app/commits/odd%23name');
    await tokenClient().resolveRef('acme', 'app', 'feature/a/b');
    assert.equal(fake.calls[1].url, '/repos/acme/app/commits/feature/a/b');
  });

  it('validRef follows git: the 15 invalid shapes and some valid ones', () => {
    for (const bad of ['-x', 'a..b', 'a b', 'a\nb', 'x.lock', '@{1}', 'a//b', 'a/', '/a', 'a:b', 'a~1', 'a^', 'a*', '[a', 'a'.repeat(256), '', 'a?b', 'a\\b', 'a\x7f']) assert.equal(validRef(bad), false, JSON.stringify(bad));
    for (const good of ['main', 'feature/a/b', 'v1.10.0', 'odd#name', 'refs/heads/x', 'HEAD', 'abc1234', 'a'.repeat(255)]) assert.equal(validRef(good), true, good);
  });
});

describe('listCommitsPage', () => {
  it('builds the query in a fixed order and encodes values', async () => {
    const from = app()[10].sha;
    const r = await tokenClient().listCommitsPage('acme', 'app', { sha: from, path: 'a b/é#.md', since: '2026-12-01T00:00:00Z', until: '2026-12-11T00:00:00Z', perPage: 5, page: 1 });
    assert.equal(fake.calls[0].url, `/repos/acme/app/commits?sha=${from}&path=a%20b%2F%C3%A9%23.md&since=2026-12-01T00%3A00%3A00Z&until=2026-12-11T00%3A00%3A00Z&per_page=5&page=1`);
    assert.deepEqual(r, { rows: [], hasNext: false }); // no fake commit touches that path
  });

  it('hasNext comes from Link; the last page; a page past the end; 409', async () => {
    const c = tokenClient();
    const p1 = await c.listCommitsPage('acme', 'app', { perPage: 100, page: 1 });
    assert.equal(p1.rows.length, 100);
    assert.equal(p1.hasNext, true);
    assert.deepEqual(p1.rows[0], { sha: app()[0].sha, date: app()[0].date, authorName: 'Ada Lovelace', authorEmail: 'ada@example.com', message: 'commit 0' });
    const p3 = await c.listCommitsPage('acme', 'app', { perPage: 100, page: 3 });
    assert.equal(p3.rows.length, 50);
    assert.equal(p3.hasNext, false);
    const p4 = await c.listCommitsPage('acme', 'app', { perPage: 100, page: 4 });
    assert.deepEqual(p4, { rows: [], hasNext: false });
    await code(c.listCommitsPage('acme', 'empty', { perPage: 10, page: 1 }), 'empty_repo');
    await code(c.listCommitsPage('acme', 'gone', { perPage: 10, page: 1 }), 'not_found');
  });

  it('a 403 with remaining 0 is rate_limited with the reset time; a 429 with retry-after is secondary', async () => {
    fake.intercept = () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796000000' }, body: { message: 'API rate limit exceeded' } });
    const e = await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 10, page: 1 }), 'rate_limited');
    assert.equal(e.resetAt?.getTime(), 1796000000 * 1000);
    fake.intercept = () => ({ status: 429, headers: { 'retry-after': '37' }, body: { message: 'slow down' } });
    const s = await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 10, page: 2 }), 'secondary_rate_limited');
    assert.equal(s.retryAfterS, 37);
    fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible' } });
    await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 10, page: 3 }), 'forbidden');
  });

  it('a 401 re-mints and succeeds; a second 401 is unauthorized', async () => {
    const key = join(tmp('cs-ghclient-'), 'k.pem');
    writeFileSync(key, fake.privateKeyPem);
    fake.installations = new Map([['acme', 111]]);
    const creds = credentialsFromEnv({ GITHUB_API_URL: fake.url, GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '9', GITHUB_APP_PRIVATE_KEY_FILE: key }, { now });
    const c = new GitHubClient(creds, { apiUrl: fake.url, now });
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 1 });
    assert.equal(fake.tokens.length, 1);
    fake.revokeAll(); // the cached token is now unknown to GitHub... and no new one exists until minted
    fake.tokens.push('ghs_other'); // GitHub knows a different "latest" token: the cached one gets 401
    const r = await c.listCommitsPage('acme', 'app', { perPage: 1, page: 2 });
    assert.equal(r.rows.length, 1);
    assert.equal(fake.tokens.length, 2); // 'ghs_other' + the re-minted one
    // Always 401: unauthorized after one retry.
    fake.intercept = (call) => (call.url.startsWith('/repos/') ? { status: 401, body: { message: 'Bad credentials' } } : undefined);
    fake.calls.length = 0;
    await code(c.listCommitsPage('acme', 'app', { perPage: 1, page: 3 }), 'unauthorized');
    assert.equal(fake.count('/repos/'), 2);
    rmSync(join(key, '..'), { recursive: true, force: true });
  });

  it('a credential failure is unauthorized, and no credentials is no_credentials without a request', async () => {
    const c = new GitHubClient(credentialsFromEnv({ GITHUB_APP_ID: '1' }), { apiUrl: fake.url, now });
    const e = await code(c.listCommitsPage('acme', 'app', { perPage: 1, page: 1 }), 'unauthorized');
    assert.match(e.message, /GitHub App settings incomplete/);
    const none = new GitHubClient(credentialsFromEnv({}), { apiUrl: fake.url, now });
    await code(none.resolveRef('acme', 'app', 'main'), 'no_credentials');
    assert.equal(fake.calls.length, 0);
  });

  it('a 5xx is retried once; a network error is retried once; a second failure is reported', async () => {
    let n = 0;
    fake.intercept = () => (++n === 1 ? { status: 502, body: { message: 'bad gateway' } } : undefined);
    assert.equal((await tokenClient().listCommitsPage('acme', 'app', { perPage: 3, page: 1 })).rows.length, 3);
    assert.equal(n, 2);
    n = 0;
    fake.intercept = () => (++n === 1 ? { status: 200, destroy: true } : undefined);
    assert.equal((await tokenClient().listCommitsPage('acme', 'app', { perPage: 3, page: 2 })).rows.length, 3);
    assert.equal(n, 2);
    n = 0;
    fake.intercept = () => { n++; return { status: 503, body: { message: 'down' } }; };
    const e = await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 3, page: 3 }), 'http');
    assert.equal(e.status, 503);
    assert.equal(n, 2);
    n = 0;
    fake.intercept = () => { n++; return { status: 200, destroy: true }; };
    await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 3, page: 4 }), 'network');
    assert.equal(n, 2);
  });

  it('a 301 is followed with the Authorization header kept', async () => {
    fake.intercept = (call) => (call.url.startsWith('/repos/acme/old/commits')
      ? { status: 301, headers: { location: `${fake.url}/repos/acme/app/commits?per_page=2&page=1` } } : undefined);
    const r = await tokenClient().listCommitsPage('acme', 'old', { perPage: 2, page: 1 });
    assert.equal(r.rows.length, 2);
    assert.equal(fake.calls[1].headers.authorization, 'Bearer ghp_static');
  });

  it('a slow answer is a timeout; the caller\'s own abort is not', async () => {
    GITHUB_LIMITS.timeoutMs = 80;
    fake.delayMs = 400;
    await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 1, page: 1 }), 'timeout');
    GITHUB_LIMITS.timeoutMs = 20_000;
    const ac = new AbortController();
    const p = tokenClient().listCommitsPage('acme', 'app', { perPage: 1, page: 2 }, ac.signal);
    setTimeout(() => ac.abort(new Error('client left')), 50);
    await assert.rejects(p, /client left/);
  });
});

describe('budget floor and cache', () => {
  it('remaining 499 makes the next call budget with no request, until the reset', async () => {
    const c = tokenClient();
    fake.rate = { remaining: 499, reset: Math.floor(clock / 1000) + 600 };
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 1 }); // the call that reports 499 still succeeds
    fake.calls.length = 0;
    const e = await code(c.listCommitsPage('acme', 'app', { perPage: 1, page: 2 }), 'budget');
    assert.equal(e.remaining, 499);
    assert.equal(e.resetAt?.getTime(), fake.rate.reset * 1000);
    await code(c.resolveRef('acme', 'app', 'main'), 'budget');
    assert.equal(fake.calls.length, 0);
    // Another org is not affected by this org's budget.
    fake.repos.set('Other/x', { commits: history(2), refs: {} });
    assert.equal((await c.listCommitsPage('Other', 'x', { perPage: 1, page: 1 })).rows.length, 1);
    clock += 601_000;
    fake.rate = { remaining: 4990, reset: Math.floor(clock / 1000) + 3600 };
    assert.equal((await c.listCommitsPage('acme', 'app', { perPage: 1, page: 2 })).rows.length, 1);
  });

  it('exactly 500 left is still served', async () => {
    const c = tokenClient();
    fake.rate = { remaining: 500, reset: Math.floor(clock / 1000) + 600 };
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 1 });
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 2 });
    assert.equal(fake.calls.length, 2);
  });

  it('a page is reused for 60 s, per query, then fetched again; the cache holds 200 pages', async () => {
    const c = tokenClient();
    const q = { perPage: 4, page: 1 };
    const a = await c.listCommitsPage('acme', 'app', q);
    assert.deepEqual(await c.listCommitsPage('ACME', 'APP', q), a);
    assert.equal(fake.calls.length, 1);
    await c.listCommitsPage('acme', 'app', { ...q, page: 2 });
    await c.listCommitsPage('acme', 'app', { ...q, path: 'x' });
    assert.equal(fake.calls.length, 3);
    clock += 59_000;
    await c.listCommitsPage('acme', 'app', q);
    assert.equal(fake.calls.length, 3);
    clock += 2_000;
    await c.listCommitsPage('acme', 'app', q);
    assert.equal(fake.calls.length, 4);
    GITHUB_LIMITS.commitsCacheMax = 2;
    for (const page of [1, 2, 3]) await c.listCommitsPage('acme', 'app', { perPage: 1, page });
    fake.calls.length = 0;
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 3 });
    assert.equal(fake.calls.length, 0);
    await c.listCommitsPage('acme', 'app', { perPage: 1, page: 1 }); // evicted
    assert.equal(fake.calls.length, 1);
  });

  it('errors are not cached', async () => {
    const c = tokenClient();
    fake.intercept = () => ({ status: 502, body: {} });
    await code(c.listCommitsPage('acme', 'app', { perPage: 2, page: 1 }), 'http');
    fake.intercept = undefined;
    assert.equal((await c.listCommitsPage('acme', 'app', { perPage: 2, page: 1 })).rows.length, 2);
  });
});

describe('budget floor per rate-limit resource', () => {
  it('GraphQL answers with remaining 10 do not block a REST call, and REST answers do not block GraphQL', async () => {
    const c = tokenClient();
    fake.graph.orgs = new Map([['acme', [{ name: 'app', oid: app()[0].sha }]]]);
    fake.graph.limit = 5000;
    fake.graph.used = 4990;
    fake.graph.resetAt = clock + 600_000;
    const a = await c.graphql('acme', 'query { rateLimit { remaining } }', { org: 'acme', after: null });
    assert.equal(a.status, 200);
    assert.equal(a.headers.get('x-ratelimit-resource'), 'graphql');
    assert.equal(a.headers.get('x-ratelimit-remaining'), '9');
    fake.calls.length = 0;
    // REST is a separate bucket: served.
    assert.equal(await c.resolveRef('acme', 'app', 'main'), app()[0].sha);
    assert.equal(fake.calls.length, 1);
    // The GraphQL bucket itself is below the floor until its reset.
    await code(c.graphql('acme', 'query {}', {}), 'budget');
    // A low REST answer leaves GraphQL alone once GraphQL is healthy again.
    clock += 601_000;
    fake.graph.used = 0;
    fake.graph.resetAt = clock + 3_600_000;
    fake.rate = { remaining: 10, reset: Math.floor(clock / 1000) + 600 };
    await c.resolveRef('acme', 'app', 'main');
    await code(c.resolveRef('acme', 'app', 'main'), 'budget');
    assert.equal((await c.graphql('acme', 'query {}', { org: 'acme', after: null })).status, 200);
  });

  it('a REST answer naming x-ratelimit-resource: core is keyed as core', async () => {
    const c = tokenClient();
    fake.intercept = (call) => (call.url.startsWith('/repos/') ? { status: 200, body: app()[0].sha, headers: { 'content-type': 'text/plain', 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '3' } } : undefined);
    await c.resolveRef('acme', 'app', 'main');
    fake.intercept = undefined;
    await code(c.resolveRef('acme', 'app', 'main'), 'budget');
    fake.graph.orgs = new Map([['acme', []]]);
    fake.graph.used = 0;
    assert.equal((await c.graphql('acme', 'query {}', { org: 'acme', after: null })).status, 200);
  });
});

describe('file versions: size limit, cache bound, shared requests', () => {
  let repoDir = '';
  let head = '';
  const ids: Record<string, string> = {};
  const g = (...a: string[]): string => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repoDir, stdio: 'pipe' }).toString().trim();
  const blobCalls = (): number => fake.count('/repos/acme/git/git/blobs/');
  const tooLarge = (e: Error): boolean => e.name === 'BlobTooLargeError';
  before(() => {
    repoDir = tmp('cs-blob-');
    g('init', '-q', '-b', 'main');
    writeFileSync(join(repoDir, 'big.txt'), 'b'.repeat(5000));
    writeFileSync(join(repoDir, 'small.txt'), 'small\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'files');
    head = g('rev-parse', 'HEAD');
    for (const f of ['big.txt', 'small.txt']) ids[f] = g('rev-parse', `HEAD:${f}`);
  });
  after(() => rmSync(repoDir, { recursive: true, force: true }));
  beforeEach(() => { fake.repos.set('acme/git', { commits: [], refs: {}, git: repoDir }); });

  it('a version over the limit is refused with no request when GraphQL gave its size', async () => {
    const c = tokenClient();
    assert.equal((await c.fileIds('acme', 'git', 'big.txt', [head])).get(head), ids['big.txt']);
    await assert.rejects(c.blob('acme', 'git', ids['big.txt'], undefined, 1000), tooLarge);
    assert.equal(blobCalls(), 0);
    assert.equal((await c.blob('acme', 'git', ids['big.txt'], undefined, 5000)).length, 5000);
  });

  it('without a known size, reading stops past the limit and nothing is cached', async () => {
    const c = tokenClient();
    await assert.rejects(c.blob('acme', 'git', ids['big.txt'], undefined, 1000), tooLarge);
    assert.equal(blobCalls(), 1);
    fake.intercept = (call) => (call.url.includes('/git/blobs/') ? { status: 200, headers: { 'content-length': '6000' }, body: 'c'.repeat(6000) } : undefined);
    await assert.rejects(c.blob('acme', 'git', ids['small.txt'], undefined, 1000), tooLarge);
    fake.intercept = undefined;
    assert.equal(await c.blob('acme', 'git', ids['small.txt'], undefined, 1000), 'small\n');
  });

  it('an entry over an eighth of the cache bytes is never cached', async () => {
    GITHUB_LIMITS.immutableCacheBytes = 16_000;
    const c = tokenClient();
    for (let k = 0; k < 2; k++) await c.blob('acme', 'git', ids['big.txt']);
    assert.equal(blobCalls(), 2);
    for (let k = 0; k < 2; k++) await c.blob('acme', 'git', ids['small.txt']);
    assert.equal(blobCalls(), 3);
  });

  it('identical calls at once make one request: blob, fileIds, listCommitNodes', async () => {
    fake.delayMs = 30;
    const c = tokenClient();
    const five = <T>(f: () => Promise<T>): Promise<T[]> => Promise.all(Array.from({ length: 5 }, f));
    assert.deepEqual(new Set(await five(() => c.blob('acme', 'git', ids['small.txt']))), new Set(['small\n']));
    assert.equal(blobCalls(), 1);
    await five(() => c.fileIds('acme', 'git', 'small.txt', [head]));
    assert.equal(fake.count('/graphql'), 1);
    await five(() => c.listCommitNodes('acme', 'app', { perPage: 10, page: 1 }));
    assert.equal(fake.count('/repos/acme/app/commits'), 1);
  });
});

describe('secrets', () => {
  it('a token planted in a GitHub error body never reaches GitHubError.message', async () => {
    fake.intercept = () => ({ status: 500, body: { message: 'oops ghp_ABCdef0123456789 ghs_zzz111 Bearer abc.def x-access-token:SECRET123@github.com' } });
    const e = await code(tokenClient().listCommitsPage('acme', 'app', { perPage: 1, page: 1 }), 'http');
    assert.doesNotMatch(e.message, /ghp_|ghs_|abc\.def|SECRET123/);
  });

  it('scrub removes tokens from git stderr', () => {
    const stderr = "fatal: unable to access 'https://x-access-token:ghs_AbC123xyz@github.com/acme/app.git/': 403; header Authorization: Bearer ghp_Secret999 github_pat_11ABC_def";
    const out = scrub(stderr);
    assert.doesNotMatch(out, /ghs_AbC|ghp_Secret|github_pat_|x-access-token:ghs/);
    assert.match(out, /fatal: unable to access/);
  });
});
