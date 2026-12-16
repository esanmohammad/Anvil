/**
 * list_commits (tools/commits.ts) at tool level: a fixture clone root plus the
 * fake GitHub (_github-fake.ts). Arguments, repo resolution, the render, the
 * date grammar, path and ref handling, author/query scanning (with the
 * 1,000-commit cap), a seeded property test against an independent filter, and
 * the exact error texts. Rerun a property failure with LIST_COMMITS_SEED=<seed>.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { setGitHubClient } from '../github/shared.js';
import { handleCommitTool, parseWhen, registerCommitTools } from '../tools/commits.js';
import { GITHUB_LIMITS, GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { history, startFakeGitHub, type FakeCommit, type FakeGitHub } from './_github-fake.js';
import { makeRepo, tmp } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
let fake: FakeGitHub;
let dir = '';
let src = '';
let head = '';
const DEFAULTS = { ...GITHUB_LIMITS };
const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR'];
const stash: Record<string, string | undefined> = {};

const ctx = (directoryPath: string | null = src): ServerContext => ({
  projectName: 'commits', directoryPath, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const call = async (args: Record<string, unknown>, c: ServerContext = ctx()): Promise<Result> => {
  const r = await handleCommitTool('list_commits', args, c);
  assert.ok(r, 'list_commits not served');
  return r as Result;
};
const text = (r: Result): string => r.content[0].text;
const ok = async (args: Record<string, unknown>): Promise<string> => {
  const r = await call(args);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
};
const fails = async (args: Record<string, unknown>, expected: string | RegExp): Promise<void> => {
  const r = await call(args);
  assert.equal(r.isError, true, text(r));
  if (typeof expected === 'string') assert.equal(text(r), expected);
  else assert.match(text(r), expected);
};
const shas = (out: string): string[] => [...out.matchAll(/^([0-9a-f]{12})  /gm)].map((m) => m[1]);
const listCalls = (): string[] => fake.calls.map((c) => c.url).filter((u) => /^\/repos\/[^/]+\/[^/]+\/commits\?/.test(u));
const useClient = (creds = credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' })): void => {
  setGitHubClient(new GitHubClient(creds, { apiUrl: fake.url }));
};
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' }).toString().trim();

/** A clone with an origin on GitHub and a branch called main. */
function clone(root: string, folder: string, origin: string | null): string {
  const d = makeRepo(root, folder, { 'a.txt': 'x\n' });
  git(d, 'branch', '-M', 'main');
  if (origin) git(d, 'remote', 'add', 'origin', origin);
  return d;
}

before(async () => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  fake = await startFakeGitHub();
  dir = tmp('cs-commits-');
  src = join(dir, 'sources');
  mkdirSync(src);
  const app = clone(src, 'app', 'https://github.com/acme/app.git');
  head = git(app, 'rev-parse', 'HEAD');
  clone(src, 'plain', null);
  mkdirSync(join(src, 'emptyrepo'));
  git(join(src, 'emptyrepo'), 'init', '-q', '-b', 'main');
  git(join(src, 'emptyrepo'), 'remote', 'add', 'origin', 'https://github.com/acme/empty.git');
  clone(src, 'lib', 'git@github.com:acme/gone.git');
});
after(async () => {
  for (const k of ENV_KEYS) { if (stash[k] === undefined) delete process.env[k]; else process.env[k] = stash[k]; }
  setGitHubClient(null);
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(GITHUB_LIMITS, DEFAULTS, { retry5xxOnceAfterMs: 0 });
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.acceptedTokens = new Set(['ghp_static']);
  fake.intercept = undefined;
  fake.delayMs = 0;
  fake.rate = { remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 };
  const commits = history(10);
  commits[3].sha = head; // the clone's HEAD is the fourth commit
  fake.repos = new Map([
    ['acme/app', { commits, refs: { main: commits[0].sha, 'feature/x': commits[2].sha, v1: commits[7].sha } }],
    ['acme/empty', { commits: [], refs: {}, empty: true }],
  ]);
  useClient();
});
const app = (): FakeCommit[] => fake.repos.get('acme/app')!.commits;

describe('contract', () => {
  it('is listed only with the file-tools flag', async () => {
    assert.deepEqual(registerCommitTools().map((t) => t.name), ['list_commits']);
    process.env.CODE_SEARCH_FILE_TOOLS = '0';
    try {
      assert.deepEqual(registerCommitTools(), []);
      assert.equal(await handleCommitTool('list_commits', { repo: 'app' }, ctx()), null);
    } finally { process.env.CODE_SEARCH_FILE_TOOLS = '1'; }
    assert.equal(await handleCommitTool('read_file', {}, ctx()), null);
  });

  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /Missing required argument "repo"/],
    [{ repo: 5 }, /"repo" must be a string/],
    [{ repo: 'app', ref: 3 }, /"ref" must be a string/],
    [{ repo: 'app', since: '' }, /"since" must not be empty/],
    [{ repo: 'app', until: 1 }, /"until" must be a string/],
    [{ repo: 'app', author: ['a'] }, /"author" must be a string/],
    [{ repo: 'app', query: '' }, /"query" must not be empty/],
    [{ repo: 'app', path: '' }, /"path" must not be empty/],
    [{ repo: 'app', perPage: 0 }, /"perPage" must be at least 1/],
    [{ repo: 'app', perPage: 101 }, /"perPage" must be at most 100/],
    [{ repo: 'app', perPage: 1.5 }, /"perPage" must be an integer/],
    [{ repo: 'app', page: 0 }, /"page" must be at least 1/],
    [{ repo: 'app', page: 1001 }, /"page" must be at most 1000/],
    [{ repo: 'app', page: '2' }, /"page" must be an integer/],
  ];
  for (const [args, re] of bad) {
    it(`${JSON.stringify(args)} is an error before any request`, async () => {
      await fails(args, re);
      assert.equal(fake.calls.length, 0);
    });
  }
});

describe('repos', () => {
  it('an unknown repo lists close matches; no GitHub call is made', async () => {
    await fails({ repo: 'ap' }, /^list_commits: Unknown repo "ap"\. Close matches: .*app/);
    await fails({ repo: 'zzzzzz-nothing' }, /^list_commits: Unknown repo "zzzzzz-nothing": no indexed repo has a similar name/);
    assert.equal(fake.calls.length, 0);
  });

  it('a bare name held by two orgs is ambiguous, and org/name picks one', async () => {
    const root = join(dir, 'amb');
    mkdirSync(root);
    clone(root, 'a1', 'https://github.com/x/dup.git');
    clone(root, 'a2', 'https://github.com/y/dup.git');
    const r = await call({ repo: 'dup' }, ctx(root));
    assert.equal(r.isError, true);
    assert.match(text(r), /^list_commits: Ambiguous repo "dup": it names github\.com\/x\/dup \(folder a1\) and github\.com\/y\/dup \(folder a2\)\. Give org\/name or the folder name\.$/);
    fake.repos.set('y/dup', { commits: history(2), refs: {} });
    const picked = await call({ repo: 'y/dup' }, ctx(root));
    assert.notEqual(picked.isError, true, text(picked));
    assert.match(text(picked), /^# y\/dup · commits/);
  });

  it('a clone with no GitHub origin cannot be listed', async () => {
    await fails({ repo: 'plain' }, 'list_commits: plain has no GitHub origin; its history cannot be listed.');
  });

  it('no clone root answers "sources not available yet"', async () => {
    const r = await call({ repo: 'app' }, ctx(null));
    assert.equal(r.isError, true);
    assert.match(text(r), /^list_commits: sources not available yet/);
  });

  it('org/name, host/org/name and the folder name reach the same repo', async () => {
    for (const repo of ['acme/app', 'github.com/acme/app', 'app', 'APP']) {
      fake.calls.length = 0;
      useClient();
      await ok({ repo });
      assert.match(listCalls()[0], /^\/repos\/acme\/app\/commits\?/);
    }
  });
});

describe('render', () => {
  it('golden: the default listing with the indexed marker and "more: page 2"', async () => {
    const commits = history(5, {
      author: (i) => [i === 1 ? 'Grace Hopper' : 'Ada Lovelace', i === 1 ? 'grace@example.com' : 'ada@example.com'],
      message: (i) => (i === 0 ? 'Fix the thing\n\nLong body here' : i === 2 ? `Tab\there\u0001ctl ${'x'.repeat(300)}` : `commit ${i}`),
    });
    commits[1].sha = head;
    fake.repos.set('acme/app', { commits, refs: { main: commits[0].sha } });
    const out = await ok({ repo: 'app', perPage: 3 });
    const s = (i: number): string => commits[i].sha.slice(0, 12);
    assert.equal(out, [
      '# acme/app · commits',
      'Ref: the default branch (main) · Filters: none',
      `Search index: main at ${head.slice(0, 12)} (synced about every 2 hours)`,
      '3 commits · page 1, 3 per page · more: page 2',
      '',
      `${s(0)}  2026-12-10T12:00:00Z  Ada Lovelace  Fix the thing`,
      `${s(1)}  2026-12-10T11:00:00Z  Grace Hopper  commit 1  (indexed)`,
      `${s(2)}  2026-12-10T10:00:00Z  Ada Lovelace  Tab here ctl ${'x'.repeat(200 - 'Tab here ctl '.length)}`,
    ].join('\n'));
    assert.equal(fake.calls.filter((c) => c.url.includes('/commits?')).length, 1);
    assert.match(listCalls()[0], /per_page=3&page=1$/);
    const p2 = await ok({ repo: 'app', perPage: 3, page: 2 });
    assert.match(p2, /\n2 commits · page 2, 3 per page · last page\n/);
    assert.equal(shas(p2).length, 2);
  });

  it('defaults to 50 per page, page 1; filters are listed in the Ref line', async () => {
    const out = await ok({ repo: 'app', since: '2026-12-01', until: '2026-12-11T00:00:00+02:00', author: 'ada', query: 'commit', path: 'src/' });
    assert.match(out, /^Ref: the default branch \(main\) · Filters: since 2026-12-01T00:00:00Z · until 2026-12-10T22:00:00Z · author "ada" · query "commit" · path src$/m);
    assert.match(listCalls()[0], /path=src&since=2026-12-01T00%3A00%3A00Z&until=2026-12-10T22%3A00%3A00Z&per_page=100&page=1$/);
    assert.match(await ok({ repo: 'app' }), /per page|10 commits · page 1, 50 per page · last page/);
  });

  it('0 rows: page 1 and page > 1', async () => {
    assert.match(await ok({ repo: 'app', path: 'nothing/here' }), /\n0 commits match\.$/);
    assert.match(await ok({ repo: 'app', page: 3 }), /\nNo commits on page 3: there are fewer matching commits\.$/);
  });

  it('control characters in author and message become spaces; a one-commit page is singular', async () => {
    const commits = history(1, { author: () => ['Ada\nLovelace', 'a@x'], message: () => 'a\r\nb' });
    fake.repos.set('acme/app', { commits, refs: { main: commits[0].sha } });
    const out = await ok({ repo: 'app' });
    assert.match(out, /\n1 commit · page 1, 50 per page · last page\n/);
    assert.ok(out.endsWith(`${commits[0].sha.slice(0, 12)}  2026-12-10T12:00:00Z  Ada Lovelace  a `));
  });
});

describe('dates', () => {
  const NOW = Date.parse('2026-12-11T10:30:15Z');
  const cases: Array<[string, string]> = [
    ['2026-12-01', '2026-12-01T00:00:00Z'],
    ['2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'],
    ['2026-12-01T10:00Z', '2026-12-01T10:00:00Z'],
    ['2026-12-01T10:00:05.250Z', '2026-12-01T10:00:05Z'],
    ['2026-12-01T10:00:00+02:00', '2026-12-01T08:00:00Z'],
    ['2026-12-01T00:30:00-05:30', '2026-12-01T06:00:00Z'],
    ['2026-12-01T10:00:00', '2026-12-01T10:00:00Z'],
    ['now', '2026-12-11T10:30:15Z'],
    ['today', '2026-12-11T00:00:00Z'],
    ['yesterday', '2026-12-10T00:00:00Z'],
    ['30 days ago', '2026-11-11T10:30:15Z'],
    ['1 day ago', '2026-12-10T10:30:15Z'],
    ['2 weeks ago', '2026-11-27T10:30:15Z'],
    ['5 hours ago', '2026-12-11T05:30:15Z'],
    ['90 minutes ago', '2026-12-11T09:00:15Z'],
    ['20 seconds ago', '2026-12-11T10:29:55Z'],
    ['3 months ago', '2026-09-11T10:30:15Z'],
    ['2 years ago', '2024-12-11T10:30:15Z'],
    ['last day', '2026-12-10T10:30:15Z'],
    ['last week', '2026-12-04T10:30:15Z'],
    ['last month', '2026-11-11T10:30:15Z'],
    ['last year', '2025-12-11T10:30:15Z'],
    ['  Last   WEEK ', '2026-12-04T10:30:15Z'],
    ['9999 days ago', new Date(NOW - 9999 * 86_400_000).toISOString().replace('.000Z', 'Z')],
    ['2024-02-29', '2024-02-29T00:00:00Z'],
  ];
  for (const [input, want] of cases) {
    it(`"${input}" is ${want}`, () => assert.equal(parseWhen(input, NOW), want));
  }

  it('a month subtraction clamps the day: 31 March minus 1 month is 28 February; minus 13 months from 29 Feb', () => {
    assert.equal(parseWhen('1 month ago', Date.parse('2026-03-31T12:00:00Z')), '2026-02-28T12:00:00Z');
    assert.equal(parseWhen('1 month ago', Date.parse('2024-03-31T12:00:00Z')), '2024-02-29T12:00:00Z');
    assert.equal(parseWhen('1 year ago', Date.parse('2024-02-29T00:00:00Z')), '2023-02-28T00:00:00Z');
    assert.equal(parseWhen('3 months ago', Date.parse('2026-01-31T00:00:00Z')), '2025-10-31T00:00:00Z');
    assert.equal(parseWhen('2 months ago', Date.parse('2026-01-15T00:00:00Z')), '2025-11-15T00:00:00Z');
  });

  for (const bad of ['', 'tomorrow', '2026-13-01', '2026-02-30', '2026-12-01T25:00:00Z', '2026-12-01T10:61', '2026-12-01 10:00', '0 days ago', '10000 days ago', '1 fortnight ago', 'last hour', 'last minute', 'yesterday at noon', '12/01/2026', '2026-12-01T10:00:00+25:00', '-3 days ago', 'ago']) {
    it(`"${bad}" is refused`, () => assert.equal(parseWhen(bad, NOW), null));
  }

  it('the tool sends the parsed value, and lists the forms when it cannot read one', async () => {
    await ok({ repo: 'app', since: '2026-12-01T10:00:00+02:00', until: '2026-12-09' });
    assert.match(listCalls()[0], /since=2026-12-01T08%3A00%3A00Z&until=2026-12-09T00%3A00%3A00Z&/);
    await ok({ repo: 'app', since: '2 days ago' });
    const sent = Date.parse(decodeURIComponent(/since=([^&]+)/.exec(listCalls().pop()!)![1]));
    assert.ok(Math.abs(sent - (Date.now() - 2 * 86_400_000)) < 5_000, 'about 2 days ago');
    await fails({ repo: 'app', since: 'tomorrow' }, /^list_commits: cannot read since "tomorrow"\. Accepted forms: YYYY-MM-DD, .*"last day\|week\|month\|year"\.$/);
    await fails({ repo: 'app', until: '2026-02-30' }, /cannot read until "2026-02-30"/);
    await fails({ repo: 'app', since: '2026-12-10', until: '2026-12-01' }, 'list_commits: "since" (2026-12-10T00:00:00Z) is after "until" (2026-12-01T00:00:00Z).');
    assert.equal(fake.calls.filter((c) => c.url.includes('2026-12-10T00')).length, 0);
  });
});

describe('path', () => {
  it('is sent encoded, normalised and without a trailing slash', async () => {
    await ok({ repo: 'app', path: 'docs/my file#1/é.md' });
    assert.match(listCalls()[0], /path=docs%2Fmy%20file%231%2F%C3%A9\.md&/);
    await ok({ repo: 'app', path: './src//lib/' });
    assert.match(listCalls()[1], /path=src%2Flib&/);
    await ok({ repo: 'app', path: 'a/../b' });
    assert.match(listCalls()[2], /path=b&/);
    await ok({ repo: 'app', path: '.' });
    assert.doesNotMatch(listCalls()[3], /path=/);
  });

  it('absolute paths, .. and .git are refused before any request', async () => {
    await fails({ repo: 'app', path: '/etc/passwd' }, /^list_commits: "\/etc\/passwd" is an absolute path/);
    await fails({ repo: 'app', path: '../x' }, 'list_commits: "../x" leaves the repo root.');
    await fails({ repo: 'app', path: 'a/../../x' }, 'list_commits: "a/../../x" leaves the repo root.');
    await fails({ repo: 'app', path: '.git/config' }, 'list_commits: ".git/config" is inside .git, which is never served.');
    await fails({ repo: 'app', path: 'x/.GIT/y' }, /is inside \.git/);
    await fails({ repo: 'app', path: 'a\0b' }, 'list_commits: the path contains a NUL character.');
    assert.equal(fake.calls.length, 0);
  });
});

describe('ref', () => {
  it('is resolved first, then the list is pinned to the SHA', async () => {
    const out = await ok({ repo: 'app', ref: 'feature/x' });
    assert.deepEqual(fake.calls.map((c) => c.url), ['/repos/acme/app/commits/feature/x', `/repos/acme/app/commits?sha=${app()[2].sha}&per_page=50&page=1`]);
    assert.match(out, new RegExp(`^Ref: "feature/x" → ${app()[2].sha.slice(0, 12)} · Filters: none$`, 'm'));
    assert.deepEqual(shas(out), app().slice(2).map((c) => c.sha.slice(0, 12)));
    assert.doesNotMatch(out, /Search index/);
  });

  it('the default branch by name keeps the Search index line; a commit that is the indexed one does too', async () => {
    assert.match(await ok({ repo: 'app', ref: 'main' }), /^Search index: main at /m);
    assert.match(await ok({ repo: 'app', ref: 'refs/heads/main' }), /^Search index: main at /m);
    assert.match(await ok({ repo: 'app', ref: head.slice(0, 8) }), /^Search index: main at /m);
  });

  it('an unknown ref gives the exact text; an invalid one makes no request', async () => {
    await fails({ repo: 'app', ref: 'nope' }, 'list_commits: unknown ref "nope" in acme/app: GitHub has no branch, tag or commit of that name. The default branch is main.');
    fake.calls.length = 0;
    for (const ref of ['-x', 'a..b', 'a b', 'x.lock', 'a~1']) await fails({ repo: 'app', ref }, `list_commits: "${ref}" is not a valid branch, tag or commit name.`);
    assert.equal(fake.calls.length, 0);
  });
});

describe('author and query', () => {
  const people: Array<[string, string]> = [['Ada Lovelace', 'ada@example.com'], ['Grace Hopper', 'GRACE@Navy.example'], ['Linus T', 'linus@kernel.example']];
  const set = (n: number): void => {
    const commits = history(n, { author: (i) => people[i % 3], message: (i) => (i % 5 === 0 ? `Fix Login bug ${i}` : `Add feature ${i}\n\nand a Login mention`) });
    fake.repos.set('acme/app', { commits, refs: { main: commits[0].sha } });
  };

  it('match case-insensitively on name, email and message', async () => {
    set(30);
    const commits = app();
    const by = async (args: Record<string, unknown>): Promise<string[]> => shas(await ok({ repo: 'app', perPage: 100, ...args }));
    const idx = (pred: (i: number) => boolean): string[] => commits.filter((_, i) => pred(i)).map((c) => c.sha.slice(0, 12));
    assert.deepEqual(await by({ author: 'LOVELACE' }), idx((i) => i % 3 === 0));
    assert.deepEqual(await by({ author: 'grace@navy' }), idx((i) => i % 3 === 1));
    assert.deepEqual(await by({ author: 'kernel.example' }), idx((i) => i % 3 === 2));
    assert.deepEqual(await by({ author: 'ada lovelace <ada@' }), idx((i) => i % 3 === 0));
    assert.deepEqual(await by({ query: 'fix login' }), idx((i) => i % 5 === 0));
    assert.deepEqual(await by({ query: 'AND A LOGIN MENTION' }), idx((i) => i % 5 !== 0)); // the body counts
    assert.deepEqual(await by({ query: 'login', author: 'hopper' }), idx((i) => i % 3 === 1));
    assert.deepEqual(await by({ query: 'no such text' }), []);
  });

  it('pages over the filtered rows, and says whether there is more', async () => {
    set(60); // 20 by Ada
    const all = app().filter((_, i) => i % 3 === 0).map((c) => c.sha.slice(0, 12));
    const p1 = await ok({ repo: 'app', author: 'ada', perPage: 8 });
    const p2 = await ok({ repo: 'app', author: 'ada', perPage: 8, page: 2 });
    const p3 = await ok({ repo: 'app', author: 'ada', perPage: 8, page: 3 });
    assert.deepEqual([...shas(p1), ...shas(p2), ...shas(p3)], all);
    assert.match(p1, /\n8 commits · page 1, 8 per page · more: page 2\n/);
    assert.match(p2, /\n8 commits · page 2, 8 per page · more: page 3\n/);
    assert.match(p3, /\n4 commits · page 3, 8 per page · last page\n/);
    assert.match(await ok({ repo: 'app', author: 'ada', perPage: 10, page: 2 }), /\n10 commits · page 2, 10 per page · last page\n/);
    assert.match(await ok({ repo: 'app', author: 'ada', perPage: 10, page: 3 }), /No commits on page 3/);
  });

  it('stops as soon as enough matches are found', async () => {
    set(1200);
    const out = await ok({ repo: 'app', author: 'ada', perPage: 5 });
    assert.equal(shas(out).length, 5);
    assert.match(out, /more: page 2/);
    assert.doesNotMatch(out, /Note:/);
    assert.ok(listCalls().length <= 3, `first batch only, got ${listCalls().length}`);
    assert.ok(listCalls().every((u) => /per_page=100&page=[123]$/.test(u)));
  });

  it('looks through 1,000 commits and says so when the cap cut the scan', async () => {
    set(1200);
    app().forEach((c) => { c.authorName = 'Ada'; c.authorEmail = 'a@x'; });
    app()[1150].authorName = 'Zed'; // older than the newest 1,000
    app()[500].authorName = 'Zed';
    const note = 'Note: author and query were matched against the newest 1,000 commits of the range (GitHub cannot filter by them); older commits were not searched: narrow with since, until or path.';
    const found = await ok({ repo: 'app', author: 'zed' });
    assert.deepEqual(shas(found), [app()[500].sha.slice(0, 12)]);
    assert.ok(found.endsWith(`\n\n${note}`), found);
    fake.calls.length = 0;
    app()[500].authorName = 'Ada';
    useClient(); // the first answer is cached for 60 s
    const none = await ok({ repo: 'app', author: 'zed' });
    assert.match(none, /\n0 commits match\.\n\nNote: author and query/);
    assert.equal(listCalls().length, 10, 'pages 1 to 10, no more');
    assert.ok(!listCalls().some((u) => /page=1[1-9]$/.test(u)));
  });

  it('no note when the scan ended by itself, or enough matches were found at the cap', async () => {
    set(250);
    assert.doesNotMatch(await ok({ repo: 'app', author: 'zed' }), /Note:/);
    set(1000);
    assert.doesNotMatch(await ok({ repo: 'app', author: 'zed' }), /Note:/); // exactly 1,000 commits: nothing older exists
    set(1200);
    assert.doesNotMatch(await ok({ repo: 'app', author: 'ada', perPage: 100, page: 3 }), /Note:/);
  });
});

describe('property: random filters equal an independent filter', () => {
  const seed = Number(process.env.LIST_COMMITS_SEED) || (Date.now() % 1_000_000);
  console.log(`list-commits property seed: ${seed} (rerun with LIST_COMMITS_SEED=${seed})`);
  function rng(s: number): () => number {
    let a = s >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  it('200 combinations over a seeded history', async () => {
    const r = rng(seed);
    const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const names: Array<[string, string]> = [['Ada Lovelace', 'ada@example.com'], ['grace hopper', 'Grace.H@Navy.example'], ['Linus T', 'linus@kernel.example'], ['Zoë Ünï', 'zoe@x.example'], ['Bot', 'bot@ci.example']];
    const words = ['fix', 'Add', 'refactor', 'LOGIN', 'cache', 'docs', 'retry', 'build'];
    const dirs = ['src/a.ts', 'src/b/c.ts', 'docs/x.md', 'README.md'];
    const commits = history(300, {
      author: () => pick(names),
      message: () => `${pick(words)} ${pick(words)} ${Math.floor(r() * 100)}\n\n${r() < 0.3 ? pick(words) : ''}`,
      paths: () => Array.from({ length: Math.floor(r() * 3) }, () => pick(dirs)),
    });
    fake.repos.set('acme/app', { commits, refs: { main: commits[0].sha } });
    const dates = commits.map((c) => c.date);
    for (let n = 0; n < 200; n++) {
      const args: Record<string, unknown> = { repo: 'app', page: 1 + Math.floor(r() * 4), perPage: pick([1, 3, 7, 20, 50, 100]) };
      if (r() < 0.5) args.author = pick([...names.map((x) => x[0].slice(0, 1 + Math.floor(r() * 5))), 'EXAMPLE', 'navy', 'zz-none']);
      if (r() < 0.5) args.query = pick([...words.map((w) => w.toLowerCase().slice(0, 3)), 'login', 'nothing-like-this']);
      if (r() < 0.4) args.since = pick(dates);
      if (r() < 0.4) args.until = pick(dates);
      if (r() < 0.4) args.path = pick(['src', 'src/b', 'docs', 'README.md', 'src/a.ts', 'nope']);
      const label = `case ${n} ${JSON.stringify(args)} (seed ${seed})`;
      const out = await call(args);
      if (typeof args.since === 'string' && typeof args.until === 'string' && args.since > args.until) {
        assert.equal(out.isError, true, label);
        assert.match(text(out), /is after "until"/, label);
        continue;
      }
      assert.notEqual(out.isError, true, `${label}: ${text(out)}`);
      // The independent filter.
      let want = commits.filter((c) => (typeof args.since !== 'string' || c.date >= args.since)
        && (typeof args.until !== 'string' || c.date <= args.until)
        && (typeof args.path !== 'string' || c.paths!.some((p) => p === args.path || p.startsWith(`${args.path}/`))));
      want = want.slice(0, 1000).filter((c) => (typeof args.author !== 'string' || `${c.authorName} <${c.authorEmail}>`.toLowerCase().includes((args.author as string).toLowerCase()))
        && (typeof args.query !== 'string' || c.message.toLowerCase().includes((args.query as string).toLowerCase())));
      const page = args.page as number;
      const perPage = args.perPage as number;
      assert.deepEqual(shas(text(out)), want.slice((page - 1) * perPage, page * perPage).map((c) => c.sha.slice(0, 12)), label);
      assert.equal(/more: page/.test(text(out)), want.length > page * perPage, label);
    }
  });
});

describe('errors', () => {
  it('an empty repo is not an error', async () => {
    const out = await ok({ repo: 'emptyrepo' });
    assert.equal(out, '# acme/empty · commits\nRef: the default branch (main) · Filters: none\n0 commits: the repository is empty.');
  });

  it('404: renamed or deleted, with and without the App fallback', async () => {
    await fails({ repo: 'lib' }, 'list_commits: GitHub returned 404 for acme/gone: the repo was renamed or deleted after the last sync, or the GitHub App cannot see it.');
    const key = join(dir, 'k.pem');
    writeFileSync(key, fake.privateKeyPem);
    useClient(credentialsFromEnv({ GITHUB_API_URL: fake.url, GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '9', GITHUB_APP_PRIVATE_KEY_FILE: key }, { log: () => undefined }));
    fake.installations = new Map();
    await fails({ repo: 'lib' }, 'list_commits: GitHub returned 404 for acme/gone: the repo was renamed or deleted after the last sync, or the GitHub App cannot see it (the App is not installed on acme).');
  });

  it('rate limits, the budget floor, no credentials and the timeout', async () => {
    const reset = 1796000000;
    const hhmm = new Date(reset * 1000).toISOString().slice(11, 16);
    fake.intercept = () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, body: { message: 'API rate limit exceeded' } });
    await fails({ repo: 'app' }, `list_commits: the GitHub API rate limit for acme is used up; it resets at ${hhmm} UTC. Retry after that.`);
    fake.intercept = () => ({ status: 429, headers: { 'retry-after': '37' }, body: {} });
    await fails({ repo: 'app', page: 2 }, 'list_commits: GitHub asked to slow down; retry in 37 s.');
    fake.intercept = undefined;

    useClient();
    const budgetReset = Math.floor(Date.now() / 1000) + 600;
    fake.rate = { remaining: 120, reset: budgetReset };
    await ok({ repo: 'app' });
    await fails({ repo: 'app', page: 2 }, `list_commits: GitHub API budget for acme is low (120 calls left until ${new Date(budgetReset * 1000).toISOString().slice(11, 16)} UTC); it is kept for the repo sync. Retry after that.`);

    useClient(credentialsFromEnv({}));
    await fails({ repo: 'app' }, 'list_commits: not available on this server: no GitHub credentials (GITHUB_APP_* or GITHUB_TOKEN).');

    assert.equal(DEFAULTS.timeoutMs, 20_000);
    useClient();
    fake.rate = { remaining: 4999, reset: budgetReset };
    GITHUB_LIMITS.timeoutMs = 1_000;
    fake.delayMs = 1_500;
    await fails({ repo: 'app', page: 3 }, 'list_commits: GitHub did not answer within 1 s; retry, or narrow with since, until or path.');
  });

  it('a cancelled call says so', async () => {
    fake.delayMs = 300;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r = await handleCommitTool('list_commits', { repo: 'app' }, ctx(), ac.signal);
    assert.equal(r?.isError, true);
    assert.equal(r?.content[0].text, 'list_commits: cancelled by the client.');
  });

  it('forbidden and an unexpected status read as sentences', async () => {
    fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
    await fails({ repo: 'app' }, 'list_commits: GitHub refused access to acme/app (403): the GitHub App may lack access to it.');
    fake.intercept = () => ({ status: 418, body: { message: 'teapot' } });
    await fails({ repo: 'app', page: 2 }, 'list_commits: GitHub answered HTTP 418: teapot.');
  });
});
