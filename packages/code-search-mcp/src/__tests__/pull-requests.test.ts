/**
 * get_commit_pull_requests and get_pull_request (tools/pull-requests.ts) at
 * tool level: a fixture clone root plus the fake GitHub's GraphQL (_github-fake.ts).
 * Arguments, ordering, one request per call, the render, cuts and their notes,
 * references and ticket keys, the permission wording and the org's own token.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { setGitHubClient } from '../github/shared.js';
import { COMMIT_PR_LIMITS, PR_LIMITS, handlePullRequestTool, referencesIn, registerPullRequestTools, ticketKeysIn } from '../tools/pull-requests.js';
import { GITHUB_LIMITS, GitHubClient } from '../github/client.js';
import { credentialsFromEnv, type GitHubCredentials } from '../github/credentials.js';
import { registry } from '../observability/metrics.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { history, sha, startFakeGitHub, type FakeGitHub, type FakePull, type FakeRepo } from './_github-fake.js';
import { makeRepo, tmp } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
let fake: FakeGitHub;
let dir = '';
let src = '';
const COMMIT_DEFAULTS = { ...COMMIT_PR_LIMITS };
const PR_DEFAULTS = { ...PR_LIMITS };
const GITHUB_DEFAULTS = { ...GITHUB_LIMITS };
const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR'];
const stash: Record<string, string | undefined> = {};
const URL = 'https://github.com/acme/alpha';

const ctx = (directoryPath: string | null = src): ServerContext => ({
  projectName: 'prs', directoryPath, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const call = async (tool: string, args: Record<string, unknown>, c: ServerContext = ctx()): Promise<Result> => {
  const r = await handlePullRequestTool(tool, args, c);
  assert.ok(r, `${tool} not served`);
  return r as Result;
};
const text = (r: Result): string => r.content[0].text;
const ok = async (tool: string, args: Record<string, unknown>): Promise<string> => {
  const r = await call(tool, args);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
};
const fails = async (tool: string, args: Record<string, unknown>, expected: string | RegExp): Promise<void> => {
  const r = await call(tool, args);
  assert.equal(r.isError, true, text(r));
  if (typeof expected === 'string') assert.equal(text(r), expected);
  else assert.match(text(r), expected);
};
const commitsOf = (args: Record<string, unknown>) => ok('get_commit_pull_requests', { repo: 'alpha', ...args });
const prOf = (number: number) => ok('get_pull_request', { repo: 'alpha', number });
const graphCalls = () => fake.calls.filter((c) => c.url === '/graphql');
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' }).toString().trim();
const useClient = (creds: GitHubCredentials = credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' })): void => {
  setGitHubClient(new GitHubClient(creds, { apiUrl: fake.url }));
};
/** The static token for `acme`; `others` per org (fallback: that org has no installation). */
const credsFor = (others: Record<string, { token: string; fallback: boolean }>): GitHubCredentials => ({
  mode: 'app',
  tokenFor: async (org) => others[org] ?? { token: 'ghp_static', fallback: false },
  invalidate: () => {},
});
const alpha = (): FakeRepo => fake.repos.get('acme/alpha')!;
const pull = (number: number, extra: Partial<FakePull> = {}): FakePull => ({ number, title: `PR ${number}`, state: 'OPEN', ...extra });

before(async () => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  fake = await startFakeGitHub();
  dir = tmp('cs-prs-');
  src = join(dir, 'sources');
  mkdirSync(src);
  for (const [folder, origin] of [['alpha', 'https://github.com/acme/alpha.git'], ['beta', 'https://github.com/other/beta.git']]) {
    const d = makeRepo(src, folder, { 'a.txt': 'x\n' });
    git(d, 'branch', '-M', 'main');
    git(d, 'remote', 'add', 'origin', origin);
  }
  makeRepo(src, 'plain', { 'a.txt': 'x\n' });
});
after(async () => {
  for (const k of ENV_KEYS) { if (stash[k] === undefined) delete process.env[k]; else process.env[k] = stash[k]; }
  setGitHubClient(null);
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(COMMIT_PR_LIMITS, COMMIT_DEFAULTS);
  Object.assign(PR_LIMITS, PR_DEFAULTS);
  Object.assign(GITHUB_LIMITS, GITHUB_DEFAULTS, { retry5xxOnceAfterMs: 0 });
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.mintBodies.length = 0;
  fake.tokens.length = 0;
  fake.grants = new Map();
  fake.tokenPermissions = new Map();
  fake.installations = new Map();
  fake.acceptedTokens = new Set(['ghp_static', 'ghp_other']);
  fake.intercept = undefined;
  fake.delayMs = 0;
  fake.rate = { remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 };
  const commits = history(60);
  fake.repos = new Map([
    ['acme/alpha', {
      commits,
      refs: { main: commits[0].sha },
      defaultBranch: 'main',
      pulls: [
        pull(1, { title: 'Add widget', state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z', labels: ['feature', 'team-a'] }),
        pull(2, { title: 'Rework widget', isDraft: true }),
        pull(3, { title: 'Abandoned idea', state: 'CLOSED', closedAt: '2026-12-03T08:00:00Z' }),
        pull(4, { title: 'Backport widget', state: 'MERGED', mergedAt: '2026-12-04T10:00:00Z', baseRefName: 'release/1', labels: ['backport'] }),
        ...[5, 6, 7].map((i) => pull(i)),
      ],
      commitPulls: {
        [commits[0].sha]: [1],
        [commits[1].sha]: [2, 1, 4, 3],
        [commits[3].sha]: [1, 2, 3, 4, 5, 6, 7],
      },
    } satisfies FakeRepo],
    ['other/beta', { commits: history(3), refs: {}, pulls: [pull(9, { title: 'Beta change', state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' })], commitPulls: {} }],
  ]);
  useClient();
});
const c = (i: number): string => alpha().commits[i].sha;

describe('contract', () => {
  it('is listed only with the file-tools flag', async () => {
    assert.deepEqual(registerPullRequestTools().map((t) => t.name), ['get_commit_pull_requests', 'get_pull_request']);
    process.env.CODE_SEARCH_FILE_TOOLS = '0';
    try {
      assert.deepEqual(registerPullRequestTools(), []);
      assert.equal(await handlePullRequestTool('get_pull_request', { repo: 'alpha', number: 1 }, ctx()), null);
    } finally { process.env.CODE_SEARCH_FILE_TOOLS = '1'; }
    assert.equal(await handlePullRequestTool('read_file', {}, ctx()), null);
  });

  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ['get_commit_pull_requests', {}, /Missing required argument "repo"/],
    ['get_commit_pull_requests', { repo: 'alpha' }, /Missing required argument "commits"/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: [] }, /"commits" must not be empty/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: 'abcdef1' }, /"commits" must be an array/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: [5] }, /"commits\[\]" must be a string/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: ['abcdef'] }, /"abcdef" is not a commit: give 7 to 40 hex characters/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: ['main'] }, /"main" is not a commit/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: ['a'.repeat(41)] }, /is not a commit/],
    ['get_commit_pull_requests', { repo: 'alpha', commits: Array.from({ length: 51 }, (_, i) => sha(i)) }, /"commits" has 51 entries; at most 50 per call/],
    ['get_pull_request', { repo: 'alpha' }, /Missing required argument "number"/],
    ['get_pull_request', { repo: 'alpha', number: 0 }, /"number" must be at least 1/],
    ['get_pull_request', { repo: 'alpha', number: 1.5 }, /"number" must be an integer/],
    ['get_pull_request', { repo: 'alpha', number: '3' }, /"number" must be an integer/],
  ];
  for (const [tool, args, re] of bad) {
    it(`${tool} ${JSON.stringify(args).slice(0, 60)} is an error before any request`, async () => {
      await fails(tool, args, re);
      assert.equal(fake.calls.length, 0);
    });
  }

  it('unknown repo, no GitHub origin and no clone root answer without a GitHub call', async () => {
    await fails('get_pull_request', { repo: 'zzzzzz-nothing', number: 1 }, /^get_pull_request: Unknown repo "zzzzzz-nothing"/);
    await fails('get_pull_request', { repo: 'plain', number: 1 }, 'get_pull_request: plain has no GitHub origin; its pull requests cannot be read.');
    await fails('get_commit_pull_requests', { repo: 'plain', commits: [c(0)] }, 'get_commit_pull_requests: plain has no GitHub origin; its pull requests cannot be read.');
    const r = await call('get_pull_request', { repo: 'alpha', number: 1 }, ctx(null));
    assert.match(text(r), /^get_pull_request: sources not available yet/);
    assert.equal(fake.calls.length, 0);
  });

  it('counts calls by outcome in one counter per tool', async () => {
    const count = (metric: string, outcome: string): number => Number(new RegExp(`${metric}\\{outcome="${outcome}"\\} (\\d+)`).exec(registry.render())?.[1] ?? 0);
    const was = { ok: count('code_search_get_commit_pull_requests_total', 'ok'), invalid: count('code_search_get_commit_pull_requests_total', 'invalid'), forbidden: count('code_search_get_pull_request_total', 'forbidden') };
    await commitsOf({ commits: [c(0)] });
    await fails('get_commit_pull_requests', { repo: 'alpha', commits: [] }, /./);
    fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
    await fails('get_pull_request', { repo: 'alpha', number: 1 }, /./);
    assert.equal(count('code_search_get_commit_pull_requests_total', 'ok') - was.ok, 1);
    assert.equal(count('code_search_get_commit_pull_requests_total', 'invalid') - was.invalid, 1);
    assert.equal(count('code_search_get_pull_request_total', 'forbidden') - was.forbidden, 1);
  });
});

describe('get_commit_pull_requests', () => {
  it('golden: a commit with one merged pull request and a commit with a draft', async () => {
    const out = await commitsOf({ commits: [c(0), c(1).slice(0, 7)] });
    assert.equal(out, [
      '# acme/alpha · pull requests of 2 commits',
      `${c(0).slice(0, 12)} commit 0`,
      `  #1 merged 2026-12-02T10:00:00Z into main Add widget — labels: feature, team-a — ${URL}/pull/1`,
      `${c(1).slice(0, 12)} commit 1`,
      `  #1 merged 2026-12-02T10:00:00Z into main Add widget — labels: feature, team-a — ${URL}/pull/1`,
      `  #4 merged 2026-12-04T10:00:00Z into release/1 Backport widget — labels: backport — ${URL}/pull/4`,
      `  #3 closed Abandoned idea — labels: none — ${URL}/pull/3`,
      `  #2 open (draft) Rework widget — labels: none — ${URL}/pull/2`,
    ].join('\n'));
  });

  it('puts what merged into the default branch first, then the rest by number, newest first', async () => {
    const rows = (await commitsOf({ commits: [c(1)] })).split('\n').filter((l) => l.startsWith('  #')).map((l) => l.slice(0, 5));
    assert.deepEqual(rows, ['  #1 ', '  #4 ', '  #3 ', '  #2 ']);
    // The default branch is the repo's, as GitHub says.
    alpha().defaultBranch = 'release/1';
    const other = (await commitsOf({ commits: [c(1)] })).split('\n').filter((l) => l.startsWith('  #')).map((l) => l.slice(0, 5));
    assert.deepEqual(other, ['  #4 ', '  #3 ', '  #2 ', '  #1 '].map((l, i) => (i === 3 ? '  #1 ' : l)));
  });

  it('a commit with no pull request, an unknown commit, an ambiguous short sha', async () => {
    const twin = alpha().commits[5];
    alpha().commits[6] = { ...alpha().commits[6], sha: `${twin.sha.slice(0, 9)}${'0'.repeat(31)}` };
    const out = await commitsOf({ commits: [c(2), 'deadbeef', twin.sha.slice(0, 9)] });
    assert.equal(out, [
      '# acme/alpha · pull requests of 3 commits',
      `${c(2).slice(0, 12)} commit 2`,
      '  no pull request',
      'deadbeef unknown commit',
      `${twin.sha.slice(0, 9)} ambiguous short sha: give more characters`,
    ].join('\n'));
  });

  it('a short sha shows the full 12-character commit; upper case is read as lower case', async () => {
    const out = await commitsOf({ commits: [c(0).slice(0, 7).toUpperCase()] });
    assert.match(out, new RegExp(`^# acme/alpha · pull requests of 1 commit\n${c(0).slice(0, 12)} commit 0\n`));
  });

  it('a duplicate in the input is asked once and said', async () => {
    const out = await commitsOf({ commits: [c(0), c(2), c(0), c(0).toUpperCase()] });
    assert.equal(out.split('\n').filter((l) => /^[0-9a-f]{12} /.test(l)).length, 2);
    assert.match(out, /^# acme\/alpha · pull requests of 2 commits\nNote: 2 repeated commits ignored\.\n/);
    assert.equal(JSON.parse(graphCalls()[0].body).variables.s2, undefined);
  });

  it('shows 5 pull requests of a commit and counts the rest', async () => {
    const out = await commitsOf({ commits: [c(3)] });
    assert.equal(out.split('\n').filter((l) => l.startsWith('  #')).length, 5);
    assert.match(out, /\n {2}\(\+2 more pull requests\)$/);
  });

  it('a commit in 8 pull requests shows the one merged into the default branch even when GitHub lists it last', async () => {
    alpha().pulls!.push(...[41, 42, 43, 44, 45, 46, 47].map((i) => pull(i)), pull(48, { title: 'Land it', state: 'MERGED', mergedAt: '2026-12-05T10:00:00Z' }));
    alpha().commitPulls![c(4)] = [41, 42, 43, 44, 45, 46, 47, 48];
    const out = await commitsOf({ commits: [c(4)] });
    assert.deepEqual(out.split('\n').filter((l) => l.startsWith('  #')).map((l) => l.split(' ')[2]), ['#48', '#47', '#46', '#45', '#44']);
    assert.match(out, /\n {2}\(\+3 more pull requests\)$/);
  });

  it('50 commits are one GraphQL request', async () => {
    const out = await commitsOf({ commits: alpha().commits.slice(0, 50).map((x) => x.sha) });
    assert.equal(graphCalls().length, 1);
    assert.equal(fake.calls.length, 1);
    const body = JSON.parse(graphCalls()[0].body);
    assert.equal(Object.keys(body.variables).filter((k) => /^s\d+$/.test(k)).length, 50);
    assert.equal((body.query.match(/\bc\d+: object\(/g) ?? []).length, 50);
    assert.match(out, /pull requests of 50 commits/);
    assert.equal(out.split('\n').filter((l) => /^[0-9a-f]{12} commit \d+$/.test(l)).length, 50);
  });

  it('a clipped answer says how many commits were cut and which to ask for', async () => {
    COMMIT_PR_LIMITS.maxTokens = 100; // 400 characters
    const list = [c(1), c(0), c(2), c(3)];
    const out = await commitsOf({ commits: list });
    assert.ok(out.length < 1200, String(out.length));
    assert.match(out, /^# acme\/alpha · pull requests of 4 commits\n/);
    assert.match(out, new RegExp(`\nCut: the output limit \\(100 tokens\\) was reached after 1 of 4 commits\\. Ask again for: ${c(0)}, ${c(2)}, ${c(3)}$`));
    // The commits named in the cut note give the rest.
    COMMIT_PR_LIMITS.maxTokens = 10_000;
    assert.doesNotMatch(await commitsOf({ commits: [c(0), c(2), c(3)] }), /Cut:/);
  });

  it('a commit in the middle of a wide batch is still the right one', async () => {
    const out = await commitsOf({ commits: [c(5), c(0), c(9)] });
    assert.deepEqual(out.split('\n').filter((l) => /^[0-9a-f]{12} /.test(l)), [`${c(5).slice(0, 12)} commit 5`, `${c(0).slice(0, 12)} commit 0`, `${c(9).slice(0, 12)} commit 9`]);
  });

  it('a repo of another org is asked with that org\'s own token', async () => {
    useClient(credsFor({ other: { token: 'ghp_other', fallback: false } }));
    const out = await ok('get_commit_pull_requests', { repo: 'other/beta', commits: [fake.repos.get('other/beta')!.commits[0].sha] });
    assert.match(out, /^# other\/beta · pull requests of 1 commit/);
    assert.equal(graphCalls().length, 1);
    assert.equal(graphCalls()[0].headers.authorization, 'Bearer ghp_other');
    await commitsOf({ commits: [c(0)] });
    assert.equal(graphCalls()[1].headers.authorization, 'Bearer ghp_static');
  });

  describe('errors', () => {
    const REFUSED = 'get_commit_pull_requests: GitHub refused access to pull requests of acme/alpha: the GitHub App needs the "Pull requests: read" permission (or the token lacks repo read).';
    it('HTTP 403 "Resource not accessible by integration" names the permission', async () => {
      fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, REFUSED);
    });
    it('a GraphQL FORBIDDEN error names the permission', async () => {
      fake.intercept = () => ({ status: 200, body: { data: { repository: { defaultBranchRef: { name: 'main' }, c0: null } }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'c0', 'associatedPullRequests'], message: 'Resource not accessible by integration' }] } });
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, REFUSED);
    });
    it('a GraphQL "Resource not accessible" message without a type names the permission', async () => {
      fake.intercept = () => ({ status: 200, body: { data: null, errors: [{ message: 'Resource not accessible by personal access token' }] } });
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, REFUSED);
    });
    it('an unknown repository is a 404 wording', async () => {
      const first = c(0);
      fake.repos.delete('acme/alpha');
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [first] }, /^get_commit_pull_requests: GitHub returned 404 for acme\/alpha: the repo was renamed or deleted/);
    });
    it('a used-up GraphQL rate limit says when it resets', async () => {
      fake.intercept = () => ({ status: 200, body: { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }, headers: { 'x-ratelimit-reset': String(Math.floor(Date.parse('2026-12-10T12:34:00Z') / 1000)) } });
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, /^get_commit_pull_requests: the GitHub API rate limit for acme is used up; it resets at 12:34 UTC/);
    });
    it('GitHub failing with 502 twice is an error that holds no token', async () => {
      fake.intercept = () => ({ status: 502, body: 'bad gateway' });
      const r = await call('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] });
      assert.equal(r.isError, true);
      assert.match(text(r), /^get_commit_pull_requests: GitHub answered HTTP 502/);
      assert.doesNotMatch(text(r), /ghp_/);
    });
    it('a low GitHub budget stops before the call', async () => {
      GITHUB_LIMITS.minRemaining = 6000; // the fake's graphql window holds 5,000
      await commitsOf({ commits: [c(0)] });
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, /^get_commit_pull_requests: GitHub API budget for acme is low/);
    });
  });
});

describe('get_pull_request', () => {
  const merged = (): FakePull => pull(12, {
    title: 'Add widget cache',
    state: 'MERGED',
    createdAt: '2026-11-28T09:00:00Z',
    mergedAt: '2026-12-02T10:00:00Z',
    closedAt: '2026-12-02T10:00:00Z',
    author: 'ada',
    mergedBy: 'grace',
    headRefName: 'feature/widget-cache',
    mergeCommit: sha('merge-12'),
    body: 'Adds a cache.\n\nCloses #5\nSee #7 and acme/alpha#8 (PROJ-42), also #12 and #7 again.\nEncoding is UTF-8, hash SHA-1.',
    reviewDecision: 'APPROVED',
    labels: ['feature', 'perf'],
    reviews: [{ author: 'grace', state: 'APPROVED', submittedAt: '2026-12-01T12:00:00Z' }],
    comments: 3, reviewThreads: 2, commits: 4,
    files: [
      { path: 'src/cache.ts', additions: 40, deletions: 2, changeType: 'ADDED' },
      { path: 'src/old.ts', additions: 0, deletions: 10, changeType: 'DELETED' },
      { path: 'src/widget.ts', additions: 5, deletions: 5, changeType: 'MODIFIED' },
    ],
    closing: [{ number: 5, title: 'Widgets are slow', state: 'CLOSED', repo: 'acme/alpha', labels: ['bug'] }],
  });
  beforeEach(() => {
    alpha().pulls!.push(merged());
    alpha().issues = [
      { number: 7, kind: 'issue', title: 'Cache design', state: 'OPEN', labels: ['design'] },
      { number: 8, kind: 'pull', title: 'Cache prototype', state: 'MERGED' },
    ];
  });

  it('golden: a merged pull request, its closing issue, its references (two requests in all) and its files', async () => {
    const out = await prOf(12);
    assert.equal(out, [
      '# acme/alpha#12 · Add widget cache',
      `URL: ${URL}/pull/12`,
      `State: merged 2026-12-02T10:00:00Z by grace · merge commit ${sha('merge-12')}`,
      'Branches: main <- feature/widget-cache',
      'Author: ada · created 2026-11-28T09:00:00Z',
      'Labels: feature, perf',
      'Review: approved',
      '  - grace approved 2026-12-01T12:00:00Z',
      'Size: 3 files, +45 -17 · 4 commits · 3 comments · 2 review threads',
      'Closes:',
      `  - acme/alpha#5 issue, closed: Widgets are slow — labels: bug — https://github.com/acme/alpha/issues/5`,
      'Also mentioned in the title or description:',
      `  - acme/alpha#7 issue, open: Cache design — labels: design — ${URL}/issues/7`,
      `  - acme/alpha#8 pull request, merged: Cache prototype — labels: none — ${URL}/pull/8`,
      'Ticket keys mentioned (not fetched): PROJ-42',
      'Description:',
      'Adds a cache.',
      '',
      'Closes #5',
      'See #7 and acme/alpha#8 (PROJ-42), also #12 and #7 again.',
      'Encoding is UTF-8, hash SHA-1.',
      'Changed files (3):',
      '  A src/cache.ts (+40 -2)',
      '  D src/old.ts (+0 -10)',
      '  M src/widget.ts (+5 -5)',
    ].join('\n'));
    assert.equal(graphCalls().length, 2, 'the pull request, then every reference in one request');
    const refCall = JSON.parse(graphCalls()[1].body);
    assert.deepEqual([refCall.variables.i0, refCall.variables.i1, refCall.variables.i2], [7, 8, undefined]);
  });

  it('an open draft from a fork', async () => {
    alpha().pulls!.push(pull(20, { title: 'Try it', isDraft: true, author: 'fork-user', headRefName: 'try', headRepository: 'fork-user/alpha', body: 'WIP' }));
    const out = await prOf(20);
    assert.match(out, /\nState: open \(draft\)\n/);
    assert.match(out, /\nBranches: main <- try \(fork fork-user\/alpha\)\n/);
    assert.match(out, /\nReview: no decision\nSize: 0 files, \+0 -0 · 1 commits · 0 comments · 0 review threads\nCloses: none\nDescription:\nWIP\nChanged files \(0\):$/);
    assert.equal(graphCalls().length, 1, 'no references: no second request');
  });

  it('a pull request whose fork is gone', async () => {
    alpha().pulls!.push(pull(21, { headRepository: null, author: null }));
    const out = await prOf(21);
    assert.match(out, /\nBranches: main <- feature \(fork repository deleted\)\n/);
    assert.match(out, /\nAuthor: ghost · created /);
  });

  it('closed without merging shows the close date and no merge commit', async () => {
    alpha().pulls!.push(pull(22, { state: 'CLOSED', closedAt: '2026-12-05T05:00:00Z', author: 'ada' }));
    const out = await prOf(22);
    assert.match(out, /\nState: closed 2026-12-05T05:00:00Z\n/);
    assert.doesNotMatch(out, /merge commit/);
  });

  it('no description is said', async () => {
    alpha().pulls!.push(pull(23, { body: '' }), pull(24, { body: null }));
    for (const num of [23, 24]) assert.match(await prOf(num), /\nDescription: \(none\)\nChanged files \(0\):$/);
  });

  it('a long description is cut at the limit with the note, and the limit is the characters shown', async () => {
    alpha().pulls!.push(pull(25, { body: `${'x'.repeat(25_000)}` }));
    const out = await prOf(25);
    const body = out.slice(out.indexOf('Description:\n') + 13, out.indexOf('\n[description cut'));
    assert.equal(body.length, 20_000);
    assert.match(out, new RegExp(`\\n\\[description cut after 20,000 of 25,000 characters; the rest: ${URL}/pull/25\\]\\n`));
    PR_LIMITS.maxBodyChars = 100;
    const small = await prOf(25);
    assert.match(small, /\n\[description cut after 100 of 25,000 characters/);
    // Never inside a surrogate pair.
    alpha().pulls!.push(pull(26, { body: `${'a'.repeat(99)}😀tail` }));
    assert.doesNotMatch(await prOf(26), /\uD83D(?!\uDE00)/);
    assert.match(await prOf(26), /\n\[description cut after 99 of /);
  });

  it('shows the closing issues of a fork-free pull request and does not look them up again', async () => {
    alpha().pulls!.push(pull(27, { body: 'Fixes #5 and #6', closing: [{ number: 5, title: 'Five', state: 'OPEN', repo: 'acme/alpha' }, { number: 6, title: 'Six', state: 'CLOSED', repo: 'acme/alpha', labels: ['a', 'b'] }] }));
    const out = await prOf(27);
    assert.match(out, /\nCloses:\n {2}- acme\/alpha#5 issue, open: Five — labels: none — .*\n {2}- acme\/alpha#6 issue, closed: Six — labels: a, b — /);
    assert.doesNotMatch(out, /Also mentioned/);
    assert.equal(graphCalls().length, 1);
  });

  it('references in all forms are looked up once: #N, owner/repo#N, an issue URL and a pull URL; each once', async () => {
    alpha().pulls!.push(pull(28, { body: `a #7, ${URL}/issues/7 and ${URL}/pull/8#issuecomment-1; acme/alpha#7; &#39; C#7 x/y/acme/alpha#7 #99` }));
    const out = await prOf(28);
    assert.equal(graphCalls().length, 2);
    const q = JSON.parse(graphCalls()[1].body);
    assert.deepEqual([q.variables.i0, q.variables.i1, q.variables.i2, q.variables.i3], [7, 8, 99, undefined]);
    assert.match(out, /\n {2}- acme\/alpha#99 \(not looked up: not found, or not visible to this server\)/);
    assert.match(out, /\n {2}- acme\/alpha#7 issue, open: Cache design/);
  });

  it('more than 20 references: the first 20 are looked up, the rest listed', async () => {
    alpha().pulls!.push(pull(29, { body: Array.from({ length: 25 }, (_, i) => `#${100 + i}`).join(' ') }));
    const out = await prOf(29);
    assert.equal(graphCalls().length, 2);
    assert.equal(Object.keys(JSON.parse(graphCalls()[1].body).variables).filter((k) => /^i\d+$/.test(k)).length, 20);
    assert.equal((out.match(/over the limit of 20 references per call/g) ?? []).length, 5);
  });

  it('over 1,000 references: 20 looked up, 20 more listed, the rest counted, within the cap', async () => {
    alpha().pulls!.push(pull(36, { body: Array.from({ length: 1200 }, (_, i) => `#${1000 + i}`).join(' ') }));
    const out = await prOf(36);
    assert.equal((out.match(/over the limit of 20 references per call/g) ?? []).length, 20);
    assert.match(out, /\n {2}\+1,160 more references in the description \(not looked up\)\n/);
    assert.ok(out.length <= PR_LIMITS.maxTokens * 4, String(out.length));
  });

  it('the cap holds with a huge ticket-key list, long references and many closing issues', async () => {
    const title = 'T'.repeat(300);
    const labels = Array.from({ length: 10 }, (_, k) => `label-${k}-${'l'.repeat(50)}`);
    alpha().issues = Array.from({ length: 20 }, (_, i) => ({ number: 2000 + i, kind: 'issue' as const, title, state: 'OPEN', labels }));
    alpha().pulls!.push(pull(37, {
      body: [...Array.from({ length: 1100 }, (_, i) => `#${2000 + i}`), ...Array.from({ length: 3000 }, (_, i) => `KEY-${i}`)].join(' '),
      closing: Array.from({ length: 20 }, (_, i) => ({ number: 3000 + i, title, state: 'CLOSED', repo: 'acme/alpha', labels })),
    }));
    for (const tokens of [12_000, 3_000]) {
      PR_LIMITS.maxTokens = tokens;
      const out = await prOf(37);
      assert.ok(out.length <= tokens * 4, `${tokens}: ${out.length}`);
      assert.match(out, /^# acme\/alpha#37 · PR 37\n/);
    }
    assert.match(await prOf(37), /\n\[\d+ more lines cut at the output limit: https:\/\/github\.com\/acme\/alpha\/pull\/37\]\n/);
  });

  it('a reference to an org without credentials stays unresolved and costs no request', async () => {
    useClient(credsFor({ stranger: { token: 'ghp_static', fallback: true } }));
    alpha().pulls!.push(pull(30, { body: 'See stranger/lib#4 for context' }));
    const out = await prOf(30);
    assert.equal(graphCalls().length, 1);
    assert.match(out, /\n {2}- stranger\/lib#4 \(not looked up: no GitHub credentials for stranger\)/);
  });

  it('a reference to another org the server has credentials for is looked up with that org\'s token, in its own request', async () => {
    useClient(credsFor({ other: { token: 'ghp_other', fallback: false } }));
    alpha().pulls!.push(pull(31, { body: 'See #7 and other/beta#9' }));
    const out = await prOf(31);
    assert.equal(graphCalls().length, 3);
    assert.equal(graphCalls()[1].headers.authorization, 'Bearer ghp_static');
    assert.equal(graphCalls()[2].headers.authorization, 'Bearer ghp_other');
    assert.match(out, /\n {2}- other\/beta#9 pull request, merged: Beta change — labels: none — /);
  });

  it('a reference lookup that GitHub refuses leaves the answer whole, with the reason', async () => {
    alpha().pulls!.push(pull(32, { body: 'See #7' }));
    let n = 0;
    fake.intercept = (req) => (req.url === '/graphql' && ++n === 2 ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined);
    const out = await prOf(32);
    assert.match(out, /\n {2}- acme\/alpha#7 \(not looked up: GitHub answered: forbidden\)/);
  });

  it('ticket keys of other trackers are listed; look-alikes are not', async () => {
    assert.deepEqual(ticketKeysIn('ABC-1 ISO-8601 UTF-8 SHA-1 RFC-2616 x PROJ-123, PROJ-123 AB-9 CVE-2026-1 aBC-1 ABC-12345678 A-1 HTTP-2 TLS-1 xABC-1'), ['ABC-1', 'PROJ-123', 'AB-9']);
    alpha().pulls!.push(pull(33, { title: 'DEV-7 retry', headRefName: 'feature/OPS-55-x', body: 'UTF-8, SHA-256, WEB-1.' }));
    assert.match(await prOf(33), /\nTicket keys mentioned \(not fetched\): DEV-7, OPS-55, WEB-1\n/);
  });

  it('references: the forms, once each, in order of first appearance', () => {
    const self = { org: 'acme', repo: 'alpha' };
    assert.deepEqual(referencesIn('#3 other/x#4 https://github.com/o/r/pull/5 https://github.com/o/r/issues/5 #3 a/b#0 Other/X#4', self).map((r) => `${r.org}/${r.repo}#${r.number}`),
      ['acme/alpha#3', 'other/x#4', 'o/r#5']);
    assert.deepEqual(referencesIn('no refs: v#1 &#39; a/b/c#3 x#2 # 4 #abc', self), []);
  });

  it('more than 100 files: 100 shown and the rest counted', async () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `src/f${i}.ts`, additions: 1, deletions: 0, changeType: 'MODIFIED' }));
    alpha().pulls!.push(pull(34, { files, filesTotal: 250, changedFiles: 250 }));
    const out = await prOf(34);
    assert.match(out, /\nChanged files \(250\):\n/);
    assert.equal(out.split('\n').filter((l) => /^ {2}M src\/f\d+\.ts/.test(l)).length, 100);
    assert.match(out, new RegExp(`\\n {2}\\+150 more files: list them at ${URL}/pull/34/files$`));
    PR_LIMITS.maxFiles = 10;
    const few = await prOf(34);
    assert.equal(few.split('\n').filter((l) => /^ {2}M src\/f\d+\.ts/.test(l)).length, 10);
    assert.match(few, /\n {2}\+240 more files: list them at /);
  });

  it('the output cap is kept: the description and the files give way, and both say so', async () => {
    alpha().pulls!.push(pull(35, { body: 'word '.repeat(5000), files: Array.from({ length: 100 }, (_, i) => ({ path: `src/some/long/directory/f${i}.ts`, additions: 1, deletions: 0, changeType: 'MODIFIED' })) }));
    PR_LIMITS.maxTokens = 1000;
    const out = await prOf(35);
    assert.ok(out.length <= 1000 * 4 + 400, String(out.length));
    assert.match(out, /\n\[description cut after [\d,]+ of 25,000 characters/);
    assert.match(out, /\n {2}\+\d+ more files: list them at /);
  });

  it('an unknown pull request number is told apart from an unknown repo', async () => {
    await fails('get_pull_request', { repo: 'alpha', number: 999 }, 'get_pull_request: acme/alpha has no pull request #999: the number does not exist, or it is an issue (pull requests and issues share the numbering).');
    fake.repos.delete('acme/alpha');
    await fails('get_pull_request', { repo: 'alpha', number: 1 }, /^get_pull_request: GitHub returned 404 for acme\/alpha/);
  });

  it('the permission wording', async () => {
    fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
    await fails('get_pull_request', { repo: 'alpha', number: 1 }, 'get_pull_request: GitHub refused access to pull requests of acme/alpha: the GitHub App needs the "Pull requests: read" permission (or the token lacks repo read).');
    fake.intercept = () => ({ status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'pullRequest'], message: 'Resource not accessible by integration' }] } });
    await fails('get_pull_request', { repo: 'alpha', number: 1 }, /^get_pull_request: GitHub refused access to pull requests of acme\/alpha: the GitHub App needs the "Pull requests: read" permission/);
  });

  describe('App installation without some permissions', () => {
    const REFUSED = (tool: string): string => `${tool}: GitHub refused access to pull requests of acme/alpha: the GitHub App needs the "Pull requests: read" permission (or the token lacks repo read).`;
    const useApp = (grants: Record<string, string>): void => {
      const keyFile = join(dir, 'app.pem');
      writeFileSync(keyFile, fake.privateKeyPem);
      fake.installations = new Map([['acme', 111]]);
      fake.grants = new Map([[111, grants]]);
      useClient(credentialsFromEnv({ GITHUB_API_URL: fake.url, GITHUB_APP_ID: '12345', GITHUB_APP_INSTALLATION_ID: '999', GITHUB_APP_PRIVATE_KEY_FILE: keyFile }, { log: () => {} }));
    };
    const perms = (b: unknown): string[] => Object.keys((b as any).permissions);

    it('without pull_requests (the narrow token) both tools answer the permission error', async () => {
      useApp({ contents: 'read', metadata: 'read' });
      await fails('get_pull_request', { repo: 'alpha', number: 12 }, REFUSED('get_pull_request'));
      await fails('get_commit_pull_requests', { repo: 'alpha', commits: [c(0)] }, REFUSED('get_commit_pull_requests'));
      assert.deepEqual(fake.mintBodies.map(perms), [['contents', 'metadata']]);
    });

    it('without issues, the pull request is still returned and the issue sections are one line each', async () => {
      useApp({ contents: 'read', metadata: 'read', pull_requests: 'write' });
      const out = await prOf(12);
      assert.match(out, /^# acme\/alpha#12 · /);
      assert.match(out, /^Closes: not read \(linked issues could not be read: the token lacks issues: read\)$/m);
      assert.ok(!out.includes('Widgets are slow'));
      assert.match(out, /^Also mentioned in the title or description \(not looked up: the token lacks issues: read\): acme\/alpha#5, acme\/alpha#7, acme\/alpha#8$/m);
      assert.match(out, /^Ticket keys mentioned \(not fetched\): PROJ-42/m);
      assert.match(out, /^Changed files \(3\):/m);
      assert.equal(graphCalls().length, 2, 'the query with issues, then without');
      assert.deepEqual(fake.mintBodies.map(perms), [['contents', 'metadata', 'pull_requests']]);
      assert.match(await commitsOf({ commits: [c(0)] }), /^# acme\/alpha · pull requests of 1 commit/);
    });

    it('with all permissions the pull request has its issues, without a second query for them', async () => {
      useApp({ contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' });
      assert.match(await prOf(12), /Widgets are slow/);
      assert.equal(graphCalls().length, 2, 'the pull request, then its references');
    });
  });

  it('a repo of another org is read with that org\'s token', async () => {
    useClient(credsFor({ other: { token: 'ghp_other', fallback: false } }));
    const out = await ok('get_pull_request', { repo: 'other/beta', number: 9 });
    assert.match(out, /^# other\/beta#9 · Beta change/);
    assert.equal(graphCalls()[0].headers.authorization, 'Bearer ghp_other');
  });

  it('the query asks for exactly what the answer shows', async () => {
    await prOf(12);
    const { query, variables } = JSON.parse(graphCalls()[0].body);
    assert.deepEqual(variables, { owner: 'acme', name: 'alpha', number: 12 });
    for (const f of ['reviewDecision', 'latestReviews(first: 20)', 'closingIssuesReferences(first: 20)', 'files(first: 100)', 'mergeCommit { oid }', 'headRepository { nameWithOwner }']) assert.ok(query.includes(f), f);
    assert.doesNotMatch(query, /\bdiff\b|comments\(|patch/);
  });
});
