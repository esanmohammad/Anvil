/**
 * Readers under a versioned clone layout: the
 * clone root holds `<folder>` as a symlink to `.versions/<folder>/<n>-<sha>`,
 * and a sync switches the link to a new directory with one rename. A read_file,
 * list_tree or grep_code call must show one tree, the old or the new, never a
 * mix. Layouts are built here (symlinks into .versions directories); the
 * property tests print their seed (rerun with FRESH_SEED=<seed>).
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverRepos } from '@esankhan3/anvil-knowledge-core';

import { FILE_HOOKS, FILE_LIMITS, handleFileTool, resolveRepo } from '../tools/files.js';
import { FRESH_READ_LIMITS, handleGrepTool } from '../tools/grep.js';
import { ZoektGrep, totalsOf, type GrepFile, type GrepResult } from '../zoekt/index.js';
import { registry } from '../observability/metrics.js';
import { clearRepoIdentityCache, repoIdentity } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { tmp } from './_harness.js';
import { ZOEKT_BIN, ZOEKT_SKIP_REASON, git, makeRepo, startZoekt, tmpDir } from './_zoekt.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
type Tree = 'A' | 'B';

const SEED = Number(process.env.FRESH_SEED ?? Math.floor(Math.random() * 2 ** 31));
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const tick = (ms = 0) => new Promise<void>((r) => (ms ? setTimeout(r, ms) : setImmediate(r)));

const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR'];
const stash: Record<string, string | undefined> = {};
const DEFAULT_LIMITS = { ...FILE_LIMITS };
const DEFAULT_READ_LIMITS = { ...FRESH_READ_LIMITS };
before(() => { for (const k of ENV_KEYS) stash[k] = process.env[k]; });
after(() => {
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
});
afterEach(() => {
  Object.assign(FILE_LIMITS, DEFAULT_LIMITS);
  Object.assign(FRESH_READ_LIMITS, DEFAULT_READ_LIMITS);
  delete FILE_HOOKS.beforeListing;
});

function ctx(directoryPath: string | null): ServerContext {
  return {
    projectName: 'fresh', directoryPath, indexReady: false, startedAt: 0,
    indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
  };
}
const fileTool = async (root: string, tool: string, args: Record<string, unknown>): Promise<Result> => {
  const r = await handleFileTool(tool, args, ctx(root));
  assert.ok(r, `${tool} not served`);
  return r as Result;
};
const text = (r: Result): string => r.content[0].text;

// ---------------------------------------------------------------------------
// Layout: <root>/<folder> -> .versions/<folder>/<n>-<sha12>, a tree per id
// ---------------------------------------------------------------------------

const SHA: Record<Tree, string> = { A: 'a'.repeat(40), B: 'b'.repeat(40) };
const ORIGIN = 'https://github.com/acme/widget.git';

/** A clone whose every file carries its tree id: content, file names and the HEAD commit (a repeated hex digit). */
function writeTree(dir: string, id: Tree): void {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), `${SHA[id]}\n`);
  writeFileSync(join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${ORIGIN}\n`);
  mkdirSync(join(dir, 'shared', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'shared', 'deep', 'x.txt'), Array.from({ length: 30 }, (_, k) => `tree ${id} line ${k + 1}`).join('\n') + '\n');
  for (let i = 0; i < 3; i++) {
    mkdirSync(join(dir, `d${i}`, 'in'), { recursive: true });
    for (let j = 0; j < 4; j++) {
      writeFileSync(join(dir, `d${i}`, `${id}-${j}.txt`), `tree ${id} line 1\n`);
      writeFileSync(join(dir, `d${i}`, 'in', `${id}-${j}.txt`), `tree ${id} line 1\n`);
    }
  }
  mkdirSync(join(dir, 'subm')); // a submodule: a directory holding .git
  writeFileSync(join(dir, 'subm', '.git'), 'gitdir: ../.git/modules/subm\n');
  writeFileSync(join(dir, 'subm', 'inner.txt'), 'submodule file\n');
}

interface Layout { root: string; folder: string; dirs: Record<Tree, string>; swapTo(id: Tree): void; current(): Tree }

/** A root with `folder` linked to tree A; `swapTo` replaces the link with one rename, as a sync does. */
function layout(folder = 'widget'): Layout {
  const root = tmp('fresh-');
  const rel = (id: Tree) => join('.versions', folder, `${id === 'A' ? 1 : 2}-${SHA[id].slice(0, 12)}`);
  const dirs = { A: join(root, rel('A')), B: join(root, rel('B')) };
  writeTree(dirs.A, 'A');
  writeTree(dirs.B, 'B');
  mkdirSync(join(root, '.locks', folder), { recursive: true });
  let at: Tree = 'A';
  let n = 0;
  const swapTo = (id: Tree) => {
    const lnk = join(root, `.${folder}.lnk-${(n++).toString(36)}x`);
    symlinkSync(rel(id), lnk);
    renameSync(lnk, join(root, folder));
    at = id;
  };
  symlinkSync(rel('A'), join(root, folder));
  return { root, folder, dirs, swapTo, current: () => at };
}

/** The tree ids an answer's content lines show (a real repo's commit ids carry no tree id). */
const contentTrees = (out: string): Set<Tree> => new Set([...out.matchAll(/\btree ([AB]) line\b/g)].map((m) => m[1] as Tree));

/** The tree ids an answer shows: its content lines, its file names and the commit in its links. */
function treesIn(out: string): Set<Tree> {
  const t = new Set<Tree>();
  for (const m of out.matchAll(/\btree ([AB]) line\b/g)) t.add(m[1] as Tree);
  for (const m of out.matchAll(/\b([AB])-\d+\.txt\b/g)) t.add(m[1] as Tree);
  for (const m of out.matchAll(/\/(?:blob|tree)\/([0-9a-f]{40})(?![0-9a-f])/g)) t.add(m[1][0] === 'a' ? 'A' : 'B');
  return t;
}

let fx: Layout;
beforeEach(() => {
  clearRepoIdentityCache();
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
});
afterEach(() => { if (fx) rmSync(fx.root, { recursive: true, force: true }); });
const setup = (folder?: string): Layout => {
  fx = layout(folder);
  process.env.CODE_SEARCH_SOURCES_DIR = fx.root;
  return fx;
};

// ---------------------------------------------------------------------------

describe('read_file and list_tree under swaps', () => {
  it(`each answer is all-A or all-B across 200 swaps (seed ${SEED})`, async () => {
    const f = setup();
    const rnd = prng(SEED);
    FILE_LIMITS.concurrency = 16;
    let swapping = true;
    const seen = { A: 0, B: 0 };
    const failures: string[] = [];
    const worker = async (w: number) => {
      const r = prng(SEED + 1 + w);
      while (swapping) {
        const read = r() < 0.5;
        const out = read
          ? await fileTool(f.root, 'read_file', { repo: f.folder, path: 'shared/deep/x.txt' })
          : await fileTool(f.root, 'list_tree', { repo: f.folder, depth: 3 });
        const t = treesIn(text(out));
        if (out.isError || t.size !== 1) failures.push(`seed ${SEED}: ${read ? 'read_file' : 'list_tree'} gave trees ${[...t].join('')}, error=${out.isError}: ${text(out).slice(0, 300)}`);
        else seen[[...t][0]]++;
      }
    };
    const workers = Array.from({ length: 8 }, (_, w) => worker(w));
    for (let i = 0; i < 200; i++) {
      f.swapTo(f.current() === 'A' ? 'B' : 'A');
      await tick(rnd() < 0.5 ? 0 : 1);
    }
    swapping = false;
    await Promise.all(workers);
    assert.deepEqual(failures.slice(0, 3), [], `seed ${SEED}: ${failures.length} mixed or failed answers`);
    assert.ok(seen.A > 0 && seen.B > 0, `seed ${SEED}: the readers should see both trees (A ${seen.A}, B ${seen.B})`);
  });

  it(`50 concurrent reads of one file across swaps each show one tree (seed ${SEED})`, async () => {
    const f = setup();
    FILE_LIMITS.concurrency = 64;
    FILE_LIMITS.queue = 256;
    for (let round = 0; round < 4; round++) {
      const reads = Array.from({ length: 50 }, () => fileTool(f.root, 'read_file', { repo: f.folder, path: 'shared/deep/x.txt' }));
      for (let i = 0; i < 5; i++) { f.swapTo(f.current() === 'A' ? 'B' : 'A'); await tick(); }
      for (const out of await Promise.all(reads)) {
        assert.notEqual(out.isError, true, `seed ${SEED}: ${text(out)}`);
        assert.equal(treesIn(text(out)).size, 1, `seed ${SEED}: ${text(out).slice(0, 200)}`);
      }
    }
  });

  it('a list_tree held across a swap by a test hook lists the tree it started on', async () => {
    const f = setup();
    let first = true;
    FILE_HOOKS.beforeListing = async () => {
      if (!first) return;
      first = false;
      f.swapTo('B');
      await tick(5);
    };
    const held = await fileTool(f.root, 'list_tree', { repo: f.folder, depth: 3 });
    assert.notEqual(held.isError, true, text(held));
    assert.deepEqual([...treesIn(text(held))], ['A'], text(held));
    delete FILE_HOOKS.beforeListing;
    const after = await fileTool(f.root, 'list_tree', { repo: f.folder, depth: 3 });
    assert.deepEqual([...treesIn(text(after))], ['B'], text(after));
  });

  it('the link removed during a call leaves that call on its tree; the next call gets a clean error', async () => {
    const f = setup();
    let first = true;
    FILE_HOOKS.beforeListing = async () => {
      if (!first) return;
      first = false;
      unlinkSync(join(f.root, f.folder)); // pruned; the version directory stays (it is kept for 10 minutes)
      await tick(5);
    };
    const during = await fileTool(f.root, 'list_tree', { repo: f.folder, depth: 2 });
    assert.notEqual(during.isError, true, text(during));
    assert.deepEqual([...treesIn(text(during))], ['A']);
    delete FILE_HOOKS.beforeListing;
    for (const [tool, args] of [['read_file', { repo: f.folder, path: 'shared/deep/x.txt' }], ['list_tree', { repo: f.folder }]] as const) {
      const gone = await fileTool(f.root, tool, args);
      assert.equal(gone.isError, true, text(gone));
      assert.match(text(gone), /Unknown repo|Not found|does not resolve to a directory inside the clone root/);
    }
  });

  it('the link and its version directory both removed during a call: an error answer, no crash', async () => {
    const f = setup();
    let first = true;
    FILE_HOOKS.beforeListing = async () => {
      if (!first) return;
      first = false;
      unlinkSync(join(f.root, f.folder));
      rmSync(f.dirs.A, { recursive: true, force: true });
      await tick(5);
    };
    const r = await fileTool(f.root, 'list_tree', { repo: f.folder });
    assert.equal(r.isError, true, text(r));
    assert.match(text(r), /^list_tree (failed|: )/);
  });

  it('a symlink to outside the repo and a symlink loop in a linked repo are refused as in a plain clone; a submodule directory is not listed', async () => {
    const f = setup();
    for (const dir of [f.dirs.A, f.dirs.B]) {
      symlinkSync('../../../../outside-secret.txt', join(dir, 'link-out'));
      symlinkSync('/etc/hosts', join(dir, 'link-abs'));
      symlinkSync('loop-b', join(dir, 'loop-a'));
      symlinkSync('loop-a', join(dir, 'loop-b'));
    }
    writeFileSync(join(f.root, '..', 'outside-secret.txt'), 'topsecret\n');
    for (const p of ['link-out', 'link-abs']) {
      const r = await fileTool(f.root, 'read_file', { repo: f.folder, path: p });
      assert.equal(r.isError, true, text(r));
      assert.match(text(r), /outside the repo: refused/);
    }
    const loopFile = await fileTool(f.root, 'read_file', { repo: f.folder, path: 'loop-a' });
    assert.match(text(loopFile), /symlink to loop-b; symlinks are not followed|a symlink to loop-b/);
    const through = await fileTool(f.root, 'read_file', { repo: f.folder, path: 'loop-a/x' });
    assert.equal(through.isError, true, text(through));
    assert.match(text(through), /symlinks are not followed/);
    const tree = await fileTool(f.root, 'list_tree', { repo: f.folder, depth: 2 });
    assert.doesNotMatch(text(tree), /subm/);
    const sub = await fileTool(f.root, 'list_tree', { repo: f.folder, path: 'subm' });
    assert.equal(sub.isError, true, text(sub));
    assert.match(text(sub), /submodule or an empty directory/);
  });

  it('a clone folder that is a link to a directory outside the clone root is still refused', async () => {
    const f = setup('escaped');
    const outside = tmp('fresh-out-');
    writeTree(outside, 'A');
    rmSync(join(f.root, 'escaped'));
    symlinkSync(outside, join(f.root, 'escaped'));
    for (const tool of ['read_file', 'list_tree']) {
      const r = await fileTool(f.root, tool, { repo: 'escaped', path: 'shared/deep/x.txt' });
      assert.equal(r.isError, true, text(r));
      assert.match(text(r), /does not resolve to a directory inside the clone root: refused\./);
    }
    rmSync(outside, { recursive: true, force: true });
  });

  it('the link is read once: the identity in the Link line and the content come from the same version', async () => {
    const f = setup();
    for (const id of ['A', 'B', 'A'] as const) {
      f.swapTo(id);
      const out = text(await fileTool(f.root, 'read_file', { repo: f.folder, path: 'shared/deep/x.txt' }));
      assert.deepEqual([...treesIn(out)], [id], out);
      const identity = await repoIdentity(f.root, f.folder);
      assert.equal(identity?.commit, SHA[id], 'repoIdentity follows the swap');
    }
  });
});

describe('the layout directories are never shown', () => {
  it('resolveRepo, close matches and discoverRepos skip .versions, .locks and a link made for a moment', async () => {
    const f = setup();
    // A swap in flight: the link to rename onto the folder exists, with a .git behind it.
    symlinkSync(join('.versions', f.folder, `1-${SHA.A.slice(0, 12)}`), join(f.root, `.${f.folder}.lnk-9zz`));
    const names = discoverRepos(f.root).map((r) => r.name).filter((n) => !n.startsWith(`.${f.folder}.lnk-`));
    assert.deepEqual(names, [f.folder], 'discoverRepos');
    for (const input of ['.versions', '.locks', 'versions', 'locks', `.${f.folder}.lnk-9zz`, `${f.folder}.lnk-9zz`]) {
      const r = await resolveRepo(f.root, input);
      assert.ok('error' in r, `${input} must not resolve`);
      assert.doesNotMatch(r.error, /Close matches: .*(\.versions|\.locks|\.lnk-)/, `${input}: ${r.error}`);
    }
    const near = await resolveRepo(f.root, 'widge');
    assert.ok('error' in near && /Close matches: widget\./.test(near.error), JSON.stringify(near));
    const ok = await resolveRepo(f.root, f.folder);
    assert.ok(!('error' in ok), JSON.stringify(ok));
    assert.equal(ok.name, f.folder);
    assert.equal(ok.path, f.dirs.A, 'the pinned path is the real version directory');
    assert.deepEqual(readdirSync(f.root).filter((n) => !n.startsWith('.')), [f.folder]);
  });
});

// ---------------------------------------------------------------------------
// grep_code: Zoekt answers with files at two commits of one repo
// ---------------------------------------------------------------------------

const grepTool = async (args: Record<string, unknown>, root: string): Promise<Result> => {
  const r = await handleGrepTool('grep_code', args, ctx(root));
  assert.ok(r, 'grep_code not served');
  return r as Result;
};
const retries = (): number => {
  const m = /code_search_queries_total\{[^}]*mode="grep"[^}]*outcome="version_retry"[^}]*\} (\d+)|code_search_queries_total\{[^}]*outcome="version_retry"[^}]*mode="grep"[^}]*\} (\d+)/.exec(registry.render());
  return m ? Number(m[1] ?? m[2]) : 0;
};

describe('grep_code retries an answer that mixes two commits of one repo (stubbed engine)', () => {
  const file = (repo: string, path: string, commit: string): GrepFile => ({
    repo, path, language: 'Text', commit, matchCount: 1, matchLines: [1], score: 1,
    lines: [{ line: 1, text: `tree ${commit[0] === 'a' ? 'A' : 'B'} line 1`, match: true, cut: false }],
  });
  const answer = (files: GrepFile[]): GrepResult => ({
    totals: totalsOf(files), capped: false, maxMatches: 1_000_000, files, contextLines: 0, languages: [], unknownLanguages: [], elapsedMs: 1,
  });
  const MIXED = () => answer([file('widget', 'a.txt', SHA.A), file('widget', 'b.txt', SHA.B)]);
  const CLEAN = () => answer([file('widget', 'a.txt', SHA.B), file('widget', 'b.txt', SHA.B)]);
  const realSearch = ZoektGrep.prototype.search;
  let calls = 0;
  const plan = (answers: Array<() => GrepResult>) => {
    calls = 0;
    ZoektGrep.prototype.search = (async () => answers[Math.min(calls++, answers.length - 1)]()) as typeof realSearch;
  };
  beforeEach(() => {
    setup();
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = fx.root;
    FRESH_READ_LIMITS.versionRetryMs = 1;
  });
  afterEach(() => { ZoektGrep.prototype.search = realSearch; });
  after(() => { ZoektGrep.prototype.search = realSearch; });

  it('flag on: a mixed answer is searched again and the clean one is shown; the retry is counted', async () => {
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    plan([MIXED, CLEAN]);
    const before = retries();
    const r = await grepTool({ pattern: 'tree', repos: 'widget' }, fx.root);
    assert.notEqual(r.isError, true, text(r));
    assert.deepEqual([...treesIn(text(r))].sort(), ['B']);
    assert.equal(calls, 2);
    assert.equal(retries() - before, 1);
  });

  it('flag on: still mixed after two retries is an error, never a mixed answer', async () => {
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    plan([MIXED]);
    const before = retries();
    const r = await grepTool({ pattern: 'tree', repos: 'widget' }, fx.root);
    assert.equal(r.isError, true, text(r));
    assert.equal(text(r), 'grep_code: widget was being updated during the search; retry in a few seconds.');
    assert.equal(calls, 3, 'the search and two retries');
    assert.equal(retries() - before, 2);
  });

  it('flag on: an answer of one commit, or of one commit per repo, is searched once', async () => {
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    plan([() => answer([file('widget', 'a.txt', SHA.A), file('other', 'b.txt', SHA.B), file('widget', 'c.txt', SHA.A)])]);
    // "other" is not a clone here: it is dropped as gone, the widget files are one commit.
    const r = await grepTool({ pattern: 'tree' }, fx.root);
    assert.notEqual(r.isError, true, text(r));
    assert.equal(calls, 1);
  });

  it('flag off: the answer is as today (one search, no retry, no error)', async () => {
    delete process.env.CODE_SEARCH_FRESH_CLONES;
    plan([MIXED]);
    const before = retries();
    const r = await grepTool({ pattern: 'tree', repos: 'widget' }, fx.root);
    assert.notEqual(r.isError, true, text(r));
    assert.equal(calls, 1);
    assert.equal(retries(), before);
  });
});

// ---------------------------------------------------------------------------
// grep_code on a real zoekt-webserver, a linked repo re-indexed under greps
// ---------------------------------------------------------------------------

const skip = ZOEKT_SKIP_REASON;

/** zoekt-git-index on the link path (as zoekt_index does), small shards so the repo has many. */
const indexLinked = (indexDir: string, linkPath: string, shardLimit: number): Promise<void> => new Promise((resolve, reject) => {
  execFile(ZOEKT_BIN.gitIndex!, ['-allow_missing_branches', '-index', indexDir, '-shard_limit', String(shardLimit), '-file_limit', '2097152', linkPath],
    { maxBuffer: 16 * 1024 * 1024 }, (err, _o, stderr) => (err ? reject(new Error(`zoekt-git-index: ${stderr}`)) : resolve()));
});

/** A real git repo with `count` files, each carrying the tree id, one commit. */
function gitTree(dir: string, id: Tree, count: number): string {
  const parent = tmpDir('fresh-git-');
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) files[`f${String(i).padStart(2, '0')}.txt`] = Array.from({ length: 20 }, (_, k) => `tree ${id} line ${k + 1} filler ${'x'.repeat(40)}`).join('\n') + '\n';
  makeRepo(parent, 'repo', files, { origin: ORIGIN });
  mkdirSync(join(dir, '..'), { recursive: true });
  renameSync(join(parent, 'repo'), dir);
  rmSync(parent, { recursive: true, force: true });
  return git(dir, 'rev-parse', 'HEAD').trim();
}

describe('grep_code on a linked repo with a real zoekt-webserver', { skip }, () => {
  let root = '';
  let indexDir = '';
  let server: Awaited<ReturnType<typeof startZoekt>> | null = null;
  const dirs = { A: '', B: '' };
  const commits: Record<Tree, string> = { A: '', B: '' };
  const folder = 'linked';
  const rel = (id: Tree) => join('.versions', folder, `${id === 'A' ? 1 : 2}-x${id}`);
  let swapN = 0;
  const swapTo = (id: Tree) => {
    const lnk = join(root, `.${folder}.lnk-${(swapN++).toString(36)}g`);
    symlinkSync(rel(id), lnk);
    renameSync(lnk, join(root, folder));
  };

  before(async () => {
    root = tmpDir('fresh-grep-');
    indexDir = tmpDir('fresh-idx-');
    for (const id of ['A', 'B'] as const) {
      dirs[id] = join(root, rel(id));
      commits[id] = gitTree(dirs[id], id, 24);
    }
    symlinkSync(rel('A'), join(root, folder));
    await indexLinked(indexDir, join(root, folder), 4_000);
    server = await startZoekt(indexDir, 1);
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    process.env.CODE_SEARCH_SOURCES_DIR = root;
    process.env.CODE_SEARCH_ZOEKT_ADDR = server.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = indexDir;
  });
  after(async () => {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  });

  it('a repo indexed on its link path is named by the link (the folder), not by its version directory', async () => {
    assert.ok(readdirSync(indexDir).filter((f) => f.endsWith('.zoekt')).length > 1, 'the repo is indexed in several shards');
    const r = await grepTool({ pattern: 'tree A line 1 ', repos: folder, maxResults: 100 }, root);
    assert.notEqual(r.isError, true, text(r));
    assert.match(text(r), new RegExp(`^### ${folder}/f00\\.txt`, 'm'));
    assert.doesNotMatch(text(r), /\.versions|1-xA/);
  });

  it(`greps during 12 swaps and re-indexes show one commit per answer, or the updating error (seed ${SEED})`, async () => {
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    FRESH_READ_LIMITS.versionRetryMs = 50;
    let running = true;
    const answers = { A: 0, B: 0, updating: 0 };
    const failures: string[] = [];
    const before = retries();
    const greper = async () => {
      while (running) {
        const r = await grepTool({ pattern: 'tree [AB] line 1 ', regex: true, repos: folder, maxResults: 100 }, root);
        const t = contentTrees(text(r));
        if (r.isError) {
          if (/was being updated during the search/.test(text(r))) answers.updating++;
          else failures.push(`seed ${SEED}: ${text(r)}`);
        } else if (t.size === 1) answers[[...t][0]]++;
        else failures.push(`seed ${SEED}: trees ${[...t].join('')}`);
      }
    };
    const greps = Array.from({ length: 3 }, greper);
    await tick(150);
    for (let i = 0; i < 12; i++) {
      const id: Tree = i % 2 === 0 ? 'B' : 'A';
      swapTo(id);
      await indexLinked(indexDir, join(root, folder), 4_000);
      await tick(80);
    }
    running = false;
    await Promise.all(greps);
    console.log(`  grep answers: A ${answers.A}, B ${answers.B}, updating errors ${answers.updating}, version retries ${retries() - before}`);
    assert.deepEqual(failures.slice(0, 3), [], `seed ${SEED}: ${failures.length} mixed or failed answers`);
    assert.ok(answers.A + answers.B > 0);
  });
});
