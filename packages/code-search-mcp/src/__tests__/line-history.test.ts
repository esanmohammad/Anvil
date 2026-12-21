/**
 * get_line_history (tools/line-history.ts) at tool level: clones made here
 * with git, served by the fake GitHub from the same repositories
 * (_github-fake.ts, git-backed). Every history case is also checked against
 * `git log --first-parent -L`; then the continuations, shared fetches, limits,
 * errors, and seeded random histories with merges and renames.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { setGitHubClient } from '../github/shared.js';
import { GITHUB_LIMITS, GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { HISTORY_LIMITS, handleLineHistoryTool, registerLineHistoryTools } from '../tools/line-history.js';
import type { ServerContext } from '../server.js';
import { startFakeGitHub, type FakeGitHub } from './_github-fake.js';
import { generate, gitLineLog, randomRange, Rng } from './_history-gen.js';
import { tmp } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
let fake: FakeGitHub;
let dir = '';
let src = '';
const LIMITS = { ...HISTORY_LIMITS };
const GH = { ...GITHUB_LIMITS };
const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR'];
const saved: Record<string, string | undefined> = {};

const ctx = (): ServerContext => ({
  projectName: 'history', directoryPath: src, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const call = async (args: Record<string, unknown>): Promise<Result> => {
  const r = await handleLineHistoryTool('get_line_history', args, ctx());
  assert.ok(r, 'get_line_history not served');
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
const shas = (out: string): string[] => [...out.matchAll(/^([0-9a-f]{12})  \d{4}-\d\d-\d\dT/gm)].map((m) => m[1]);
const freshClient = (): void => setGitHubClient(new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url }));
const lines = (...xs: Array<string | number>): string => xs.map((x) => (typeof x === 'number' ? `line ${x}` : x)).join('\n') + '\n';
const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const more = (out: string): Record<string, unknown> | null => {
  const m = /More: call again with ref=([0-9a-f]{40}), path=(\S+), startLine=(\d+), endLine=(\d+)/.exec(out);
  return m ? { ref: m[1], path: m[2], startLine: Number(m[3]), endLine: Number(m[4]) } : null;
};

interface Repo { name: string; dir: string; commit(msg: string, files: Record<string, string | null>): string; git(...a: string[]): string }
let repos = 0;
let clock = 1_700_000_000;
function git(cwd: string, ...a: string[]): string {
  clock += 60;
  return execFileSync('git', ['-c', 'user.email=ada@example.com', '-c', 'user.name=Ada Lovelace', ...a], {
    cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` },
  }).toString().trim();
}
/** A clone (folder rN, origin acme/rN, branch main) that the fake GitHub serves from itself. */
function newRepo(): Repo {
  const name = `r${++repos}`;
  const d = join(src, name);
  mkdirSync(d);
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
  fake.repos.set(`acme/${name}`, { commits: [], refs: {}, git: d });
  return {
    name,
    dir: d,
    git: (...a) => git(d, ...a),
    commit(msg, files) {
      for (const [p, c] of Object.entries(files)) {
        if (c === null) { git(d, 'rm', '-q', p); continue; }
        mkdirSync(dirname(join(d, p)), { recursive: true });
        writeFileSync(join(d, p), c);
      }
      git(d, 'add', '-A');
      git(d, 'commit', '-q', '--allow-empty', '-m', msg);
      return git(d, 'rev-parse', 'HEAD');
    },
  };
}
const s12 = (sha: string): string => sha.slice(0, 12);
/** The tool's SHAs for one range equal git's, and are `expected`. */
async function history(r: Repo, path: string, a: number, b: number, expected: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const out = await ok({ repo: r.name, path, startLine: a, endLine: b, ...extra });
  const want = (await gitLineLog(r.dir, 'HEAD', a, b, path)).map(s12);
  assert.deepEqual(shas(out), want, `git log -L disagrees\n${out}`);
  assert.deepEqual(shas(out), expected.map(s12), out);
  return out;
}

before(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  fake = await startFakeGitHub();
  dir = tmp('cs-history-');
  src = join(dir, 'sources');
  mkdirSync(src);
});
after(async () => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  setGitHubClient(null);
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(HISTORY_LIMITS, LIMITS);
  Object.assign(GITHUB_LIMITS, GH, { retry5xxOnceAfterMs: 0 });
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.acceptedTokens = new Set(['ghp_static']);
  fake.intercept = undefined;
  fake.graph.inject = [];
  fake.rate = { remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 };
  freshClient();
});

describe('contract', () => {
  it('is listed and served only with the file-tools flag', async () => {
    assert.deepEqual(registerLineHistoryTools().map((t) => t.name), ['get_line_history']);
    process.env.CODE_SEARCH_FILE_TOOLS = '0';
    try {
      assert.deepEqual(registerLineHistoryTools(), []);
      assert.equal(await handleLineHistoryTool('get_line_history', { repo: 'x', path: 'y', startLine: 1, endLine: 1 }, ctx()), null);
    } finally { process.env.CODE_SEARCH_FILE_TOOLS = '1'; }
    assert.equal(await handleLineHistoryTool('list_commits', {}, ctx()), null);
  });

  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ path: 'f.txt', startLine: 1, endLine: 1 }, /Missing required argument "repo"/],
    [{ repo: 'r', startLine: 1, endLine: 1 }, /Missing required argument "path"/],
    [{ repo: 'r', path: 'f.txt' }, /give the lines: startLine and endLine, or ranges/],
    [{ repo: 'r', path: 'f.txt', startLine: 3 }, /give both startLine and endLine/],
    [{ repo: 'r', path: 'f.txt', startLine: 3, endLine: 2 }, /endLine 2 is before startLine 3/],
    [{ repo: 'r', path: 'f.txt', startLine: 0, endLine: 2 }, /"startLine" must be at least 1/],
    [{ repo: 'r', path: 'f.txt', startLine: 1, endLine: 2001 }, /lines 1-2001 are 2,001 lines; at most 2,000 per range/],
    [{ repo: 'r', path: 'f.txt', startLine: 1, endLine: 2, ranges: [{ startLine: 1, endLine: 2 }] }, /not both/],
    [{ repo: 'r', path: 'f.txt', ranges: [] }, /"ranges" must not be empty/],
    [{ repo: 'r', path: 'f.txt', ranges: range(1, 11).map((k) => ({ startLine: k, endLine: k })) }, /"ranges" has 11 ranges; at most 10/],
    [{ repo: 'r', path: 'f.txt', ranges: [3] }, /"ranges" must hold objects/],
    [{ repo: 'r', path: 'f.txt', ranges: [{ startLine: 2 }] }, /"endLine" must be an integer/],
    [{ repo: 'r', path: 'f.txt', startLine: 1, endLine: 1, maxCommits: 51 }, /"maxCommits" must be at most 50/],
    [{ repo: 'r', path: '/etc/passwd', startLine: 1, endLine: 1 }, /is an absolute path/],
    [{ repo: 'r', path: '../x', startLine: 1, endLine: 1 }, /leaves the repo root/],
    [{ repo: 'r', path: '.git/config', startLine: 1, endLine: 1 }, /inside .git/],
    [{ repo: 'r', path: 'f.txt', startLine: 1, endLine: 1, ref: 'a..b' }, /"a..b" is not a valid branch, tag or commit name/],
  ];
  for (const [args, re] of bad) {
    it(`${JSON.stringify(args).slice(0, 90)} is an error before any request`, async () => {
      await fails(args, re);
      assert.equal(fake.calls.length, 0);
    });
  }
});

describe('line tracking (each answer equals git log --first-parent -L)', () => {
  it('a range unchanged by later edits above and below it is followed by offset to where it was added', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    r.commit('insert at the top', { 'f.txt': lines('a', 'b', 'c', ...range(1, 10)) });
    r.commit('append', { 'f.txt': lines('a', 'b', 'c', ...range(1, 10), 'y', 'z') });
    r.commit('edit below', { 'f.txt': lines('a', 'b', 'c', ...range(1, 9), 'line ten', 'y', 'z') });
    const out = await history(r, 'f.txt', 7, 9, [c1]);
    assert.match(out, new RegExp(`^# acme/${r.name}/f\\.txt · history of lines 7-9 from [0-9a-f]{12} \\(the indexed commit, as read_file serves it\\)\\nfirst-parent history; renames followed\\n`));
    assert.match(out, /lines 4-6 here; added in this commit/);
    assert.match(out, new RegExp(`Origin: added in ${s12(c1)} \\(\\d{4}-\\d\\d-\\d\\dT[\\d:]+Z, Ada Lovelace\\)`));
  });

  it('an edit inside the range', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('edit 5', { 'f.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    const out = await history(r, 'f.txt', 4, 6, [c2, c1]);
    assert.match(out, new RegExp(`${s12(c2)}  \\S+  Ada Lovelace  edit 5\\nlines 4-6 here; lines 4-6 before \\(in ${s12(c1)}\\)\\n\`\`\`diff\\n- 5    line 5\\n\\+   5  five\\n\`\`\``));
  });

  it('an insertion inside the range', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('insert', { 'f.txt': lines(...range(1, 5), 'new', ...range(6, 10)) });
    const out = await history(r, 'f.txt', 4, 7, [c2, c1]);
    assert.match(out, /lines 4-7 here; lines 4-6 before/);
  });

  it('a deletion inside the range touches it; one just outside does not', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('delete 5', { 'f.txt': lines(...range(1, 4), ...range(6, 10)) });
    const out = await history(r, 'f.txt', 4, 5, [c2, c1]);
    assert.match(out, /lines 4-5 here; lines 4-6 before/);
    assert.match(out, /- 5    line 5/);
    await history(r, 'f.txt', 5, 7, [c1]); // after line 4: just above the range
    await history(r, 'f.txt', 2, 4, [c1]); // after line 4: just below the range
  });

  it('a range all added by one commit stops there', async () => {
    const r = newRepo();
    r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('add three', { 'f.txt': lines(...range(1, 5), 'x', 'y', 'z', ...range(6, 10)) });
    const out = await history(r, 'f.txt', 6, 8, [c2]);
    assert.match(out, new RegExp(`Origin: added in ${s12(c2)}`));
    assert.match(out, /\+   6  x\n\+   7  y\n\+   8  z/);
  });

  it('a range over two separate changes shows both, with the unchanged lines between', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('two edits', { 'f.txt': lines(1, 'two', ...range(3, 8), 'nine', 10) });
    const out = await history(r, 'f.txt', 1, 10, [c2, c1]);
    assert.match(out, /- 2    line 2\n\+   2  two\n  3 3  line 3\n  4 4  line 4\n  5 5  line 5\n  6 6  line 6\n  7 7  line 7\n  8 8  line 8\n- 9    line 9\n\+   9  nine/);
  });

  it('follows a rename (with an edit) to the old path', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'a.txt': lines(...range(1, 10)) });
    const c2 = r.commit('edit 5', { 'a.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    const c3 = r.commit('rename and edit', { 'a.txt': null, 'b.txt': lines(...range(1, 4), 'FIVE', ...range(6, 10)) });
    r.commit('edit 1', { 'b.txt': lines('one', ...range(2, 4), 'FIVE', ...range(6, 10)) });
    const out = await history(r, 'b.txt', 4, 6, [c3, c2, c1]);
    assert.match(out, new RegExp(`lines 4-6 here; lines 4-6 before \\(in ${s12(c2)}, as a\\.txt\\)`));
  });

  it('a file added by a later commit than the repo\'s first', async () => {
    const r = newRepo();
    r.commit('other', { 'o.txt': 'o\n' });
    const c2 = r.commit('add f', { 'f.txt': lines(...range(1, 5)) });
    r.commit('other again', { 'o.txt': 'p\n' });
    const out = await history(r, 'f.txt', 1, 5, [c2]);
    assert.match(out, new RegExp(`Origin: added in ${s12(c2)}`));
  });

  it('stops at a binary version', async () => {
    const r = newRepo();
    r.commit('binary', { 'f.txt': 'a\0b\n' });
    const c2 = r.commit('text', { 'f.txt': lines(1, 2, 3) });
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 2 });
    assert.deepEqual(shas(out), []);
    assert.match(out, new RegExp(`Binary file before ${s12(c2)}; history stops here\\.`));
  });

  it('places changes as git log -L does, not where the indent heuristic of git diff and GitHub puts them', async () => {
    const r = newRepo();
    const c1 = r.commit('one', { 'f.txt': '    x\n    x\nf()\n{\n    y\n{\nend\n' });
    const c2 = r.commit('two', { 'f.txt': '    x\n    x\n        z\n    y\n    x\nf()\n{\n    y\n{\nend\n' });
    await history(r, 'f.txt', 2, 2, [c1]); // a heuristic patch says c2 inserted line 2
    await history(r, 'f.txt', 5, 5, [c2]);
  });

  it('a merge counts by its first parent; the branch\'s own commits do not appear', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)), 'o.txt': 'o\n' });
    r.git('checkout', '-q', '-b', 'side');
    r.commit('side edit 5', { 'f.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    r.git('checkout', '-q', 'main');
    r.commit('main other', { 'o.txt': 'p\n' });
    r.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const merge = r.git('rev-parse', 'HEAD');
    const out = await history(r, 'f.txt', 4, 6, [merge, c1]);
    assert.match(out, /merge side\nlines 4-6 here; lines 4-6 before/);
    // A merge that keeps the main line's version changed nothing by its first parent.
    r.git('checkout', '-q', '-b', 'side2');
    r.commit('side2 edit 2', { 'f.txt': lines(1, 'two', 3, 4, 'five', ...range(6, 10)) });
    r.git('checkout', '-q', 'main');
    r.git('merge', '-q', '--no-ff', '-s', 'ours', '-m', 'merge side2 (ours)', 'side2');
    await history(r, 'f.txt', 1, 3, [c1]);
  });

  it('starts at ref when given', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('edit 5', { 'f.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    r.commit('edit 5 again', { 'f.txt': lines(...range(1, 4), 'FIVE', ...range(6, 10)) });
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 5, endLine: 5, ref: s12(c2) });
    assert.deepEqual(shas(out), [c2, c1].map(s12));
    assert.match(out, new RegExp(`from ${s12(c2)} \\(ref "${s12(c2)}"\\)`));
  });
});

describe('continuations', () => {
  function sixEdits(): { r: Repo; all: string[] } {
    const r = newRepo();
    const all = [r.commit('add', { 'f.txt': lines(...range(1, 10)) })];
    for (let k = 1; k <= 5; k++) all.unshift(r.commit(`edit ${k}`, { 'f.txt': lines(...range(1, 4), `five v${k}`, ...range(6, 10)) }));
    return { r, all };
  }

  it('maxCommits: the More line continues exactly where the answer stopped', async () => {
    const { r, all } = sixEdits();
    const seen: string[] = [];
    let args: Record<string, unknown> | null = { repo: r.name, path: 'f.txt', startLine: 5, endLine: 5, maxCommits: 2 };
    for (let page = 0; args && page < 5; page++) {
      const out = await ok(args);
      seen.push(...shas(out));
      const next = more(out);
      if (next) assert.equal(next.ref, all[seen.length]);
      args = next && { repo: r.name, maxCommits: 2, ...next };
    }
    assert.deepEqual(seen, all.map(s12));
    assert.deepEqual(seen, (await gitLineLog(r.dir, 'HEAD', 5, 5, 'f.txt')).map(s12));
  });

  it('scanMax: an early stop says why and continues exactly', async () => {
    HISTORY_LIMITS.scanMax = 2;
    const { r, all } = sixEdits();
    const first = await ok({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 10 });
    assert.match(first, /Stopped early: looked at 2 commits that changed the file \(the limit of one call\); each open range says how to continue\./);
    const seen = shas(first);
    let args = more(first);
    while (args) {
      const out = await ok({ repo: r.name, ...args });
      seen.push(...shas(out));
      args = more(out);
    }
    assert.deepEqual(seen, all.map(s12));
  });

  it('the answer size limit cuts at a commit and continues from it', async () => {
    HISTORY_LIMITS.maxTokens = 200;
    const { r, all } = sixEdits();
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 5, endLine: 5 });
    assert.match(out, /Answer size limit \(about 200 tokens\) reached\./);
    const shown = shas(out);
    assert.ok(shown.length < all.length);
    assert.equal(more(out)!.ref, all[shown.length]);
  });

  it('a changed line wider than the whole answer is shown, cut to the row width, and the continuation moves to the parent', async () => {
    HISTORY_LIMITS.maxTokens = 400;
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('widen 5', { 'f.txt': lines(...range(1, 4), 'x'.repeat(5000), ...range(6, 10)) });
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 5, endLine: 5, maxCommits: 1 });
    assert.deepEqual(shas(out), [s12(c2)]);
    assert.match(out, /\n\+ {3}5 {2}x{400}… \(4,600 more characters\)\n/);
    assert.ok(out.split('\n').every((l) => l.length <= 450), out);
    assert.equal(more(out)!.ref, c1);
  });

  it('a change too long for the answer is cut inside, says so, and continues from the next commit', async () => {
    HISTORY_LIMITS.maxTokens = 400;
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 40)) });
    const c2 = r.commit('widen all', { 'f.txt': range(1, 40).map((k) => `${k} ${'y'.repeat(1000)}`).join('\n') + '\n' });
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 40 });
    assert.deepEqual(shas(out), [s12(c2)]);
    assert.match(out, /\n\.\.\. [\d,]+ more lines of this change \(cut at the answer size limit\)\n/);
    assert.deepEqual(more(out), { ref: c1, path: 'f.txt', startLine: 1, endLine: 40 });
    assert.ok(out.length <= 400 * 4, String(out.length));
    const rest = await ok({ repo: r.name, ...more(out)! });
    assert.deepEqual(shas(rest), [s12(c1)]);
    assert.match(rest, new RegExp(`Origin: added in ${s12(c1)}`));
  });

  it('following More with a tiny answer size reaches the origin with the SHAs of one big call, each More older than its call', async () => {
    const r = newRepo();
    const all = [r.commit('add', { 'f.txt': lines(...range(1, 10)) })];
    for (let k = 1; k <= 5; k++) all.unshift(r.commit(`edit ${k}`, { 'f.txt': lines(...range(1, 4), `${k} ${'z'.repeat(3000)}`, ...range(6, 10)) }));
    const big = await ok({ repo: r.name, path: 'f.txt', startLine: 3, endLine: 7, maxCommits: 50 });
    assert.deepEqual(shas(big), all.map(s12));
    HISTORY_LIMITS.maxTokens = 50;
    const seen: string[] = [];
    let from = all[0];
    let args: Record<string, unknown> | null = { repo: r.name, path: 'f.txt', startLine: 3, endLine: 7 };
    for (let calls = 0; args; calls++) {
      assert.ok(calls < 10, 'More keeps repeating');
      const out = await ok(args);
      seen.push(...shas(out));
      const next = more(out);
      if (next) {
        assert.ok(all.indexOf(next.ref as string) > all.indexOf(from), `More at ${next.ref} is not older than ${from}\n${out}`);
        from = next.ref as string;
      }
      args = next && { repo: r.name, ...next };
    }
    assert.deepEqual(seen, all.map(s12));
  });

  it('pagesMax: following the chain stops with a continuation', async () => {
    HISTORY_LIMITS.pagesMax = 1;
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 3)) });
    for (let k = 0; k < 101; k++) r.commit(`other ${k}`, { 'o.txt': `${k}\n` });
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 1 });
    assert.match(out, /Stopped early: followed 100 commits of history/);
    assert.match(out, /No change to these lines in the examined history\.\nMore: call again with ref=/);
    HISTORY_LIMITS.pagesMax = LIMITS.pagesMax;
    const rest = await ok({ repo: r.name, ...more(out)! });
    assert.deepEqual(shas(rest), [s12(c1)]);
  });
});

describe('several ranges in one call', () => {
  it('share the chain and each file version (fetched once)', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('edit 1', { 'f.txt': lines('one', ...range(2, 10)) });
    const c3 = r.commit('edit 9', { 'f.txt': lines('one', ...range(2, 8), 'nine', 10) });
    const out = await ok({ repo: r.name, path: 'f.txt', ranges: [{ startLine: 1, endLine: 2 }, { startLine: 8, endLine: 9 }] });
    assert.match(out, /history of lines 1-2, 8-9 from/);
    const [one, two] = out.split('\n## ').slice(1);
    assert.deepEqual(shas(one), [c2, c1].map(s12));
    assert.deepEqual(shas(two), [c3, c1].map(s12));
    const blobs = fake.calls.filter((c) => c.url.includes('/git/blobs/')).map((c) => c.url);
    assert.equal(new Set(blobs).size, blobs.length, 'a file version fetched twice');
    assert.equal(blobs.length, 3);
    assert.equal(fake.calls.filter((c) => c.url === '/graphql').length, 1);
  });
});

describe('GitHub answers', () => {
  it('finds a renamed file on a later page of the commit\'s file list', async () => {
    fake.filesPerPage = 1;
    try {
      const r = newRepo();
      const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)), 'a1.txt': '1\n' });
      const c2 = r.commit('rename among others', { 'f.txt': null, 'y.txt': lines(...range(1, 10)), 'a1.txt': '2\n', 'a2.txt': '2\n' });
      const out = await history(r, 'y.txt', 2, 3, [c1]);
      assert.match(out, new RegExp(`Origin: added in ${s12(c1)}`));
      assert.ok(fake.calls.some((c) => c.url === `/repos/acme/${r.name}/commits/${c2}?page=2`), 'second page of the file list not read');
    } finally { fake.filesPerPage = 300; }
  });

  it('keeps file versions in a bounded cache', async () => {
    const r = newRepo();
    r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    r.commit('edit 5', { 'f.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    const args = { repo: r.name, path: 'f.txt', startLine: 5, endLine: 5 };
    const blobCalls = (): number => fake.calls.filter((c) => c.url.includes('/git/blobs/')).length;
    await ok(args);
    const first = blobCalls();
    await ok(args);
    assert.equal(blobCalls(), first, 'cached versions fetched again');
    GITHUB_LIMITS.immutableCacheMax = 1;
    freshClient();
    fake.calls.length = 0;
    await ok(args);
    await ok(args);
    assert.ok(blobCalls() > first, 'a one-entry cache kept every version');
  });
});

describe('errors', () => {
  it('a range past the end of the file names the line count', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    await fails({ repo: r.name, path: 'f.txt', ranges: [{ startLine: 1, endLine: 2 }, { startLine: 9, endLine: 12 }] },
      `get_line_history: lines 9-12 end past the end of f.txt at ${s12(c1)}, which has 10 lines.`);
    await fails({ repo: r.name, path: 'f.txt', startLine: 11, endLine: 11, ref: 'main' }, /lines 11-11 end past the end of f\.txt at [0-9a-f]{12}, which has 10 lines\./);
  });

  it('an unknown ref, path or repo', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(1, 2) });
    await fails({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 1, ref: 'nope' },
      `get_line_history: unknown ref "nope" in acme/${r.name}: GitHub has no branch, tag or commit of that name. The default branch is main.`);
    await fails({ repo: r.name, path: 'g.txt', startLine: 1, endLine: 1 }, new RegExp(`^get_line_history: Not found: ${r.name}/g\\.txt\\. See what the repo root holds with list_tree`));
    await fails({ repo: r.name, path: 'g.txt', startLine: 1, endLine: 1, ref: 'main' }, `get_line_history: Not found: g.txt at ${s12(c1)} (ref "main") of acme/${r.name}.`);
    await fails({ repo: 'no-such-repo', path: 'f.txt', startLine: 1, endLine: 1 }, /^get_line_history: Unknown repo "no-such-repo"/);
  });

  it('a permission refusal names the permission', async () => {
    const r = newRepo();
    r.commit('add', { 'f.txt': lines(1, 2) });
    fake.graph.inject = [{ status: 200, body: { data: { repository: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] } }];
    await fails({ repo: r.name, path: 'f.txt', startLine: 1, endLine: 1 },
      `get_line_history: GitHub refused access to the contents of acme/${r.name}: the GitHub App needs the "Contents: read" and "Metadata: read" permissions (or the token lacks repo read).`);
  });

  it('a GitHub failure after some commits ends the answer with how to continue', async () => {
    const r = newRepo();
    const c1 = r.commit('add', { 'f.txt': lines(...range(1, 10)) });
    const c2 = r.commit('edit 5', { 'f.txt': lines(...range(1, 4), 'five', ...range(6, 10)) });
    const c3 = r.commit('edit 5 again', { 'f.txt': lines(...range(1, 4), 'FIVE', ...range(6, 10)) });
    let blobs = 0;
    fake.intercept = (c) => (c.url.includes('/git/blobs/') && ++blobs > 2 ? { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) }, body: { message: 'API rate limit exceeded' } } : undefined);
    const out = await ok({ repo: r.name, path: 'f.txt', startLine: 5, endLine: 5 });
    assert.deepEqual(shas(out), [s12(c3)]);
    assert.match(out, /Stopped early: the GitHub API rate limit for acme is used up; it resets at \d\d:\d\d UTC\. Retry after that; each open range says how to continue\./);
    assert.equal(more(out)!.ref, c2);
    fake.intercept = undefined;
    freshClient();
    assert.deepEqual(shas(await ok({ repo: r.name, ...more(out)! })), [c2, c1].map(s12));
  });
});

describe('property: random histories through the tool equal git log --first-parent -L', () => {
  it('30 seeded histories with merges and renames, 2 ranges each', async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const name = `g${seed}`;
      const d = join(src, name);
      const g = generate(d, 9000 + seed, { merges: true, renames: true });
      execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: d });
      fake.repos.set(`acme/${name}`, { commits: [], refs: {}, git: d });
      clearRepoIdentityCache();
      const rng = new Rng(seed);
      for (let k = 0; k < 2; k++) {
        const [a, b] = randomRange(rng, g.lines);
        const out = await ok({ repo: name, path: g.path, startLine: a, endLine: b, maxCommits: 50 });
        assert.deepEqual(shas(out), (await gitLineLog(d, 'main', a, b, g.path)).map(s12), `seed ${9000 + seed}, lines ${a}-${b} of ${g.path}\n${out}`);
      }
    }
  });
});
