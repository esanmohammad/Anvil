/**
 * list_tree and read_file show exactly what git tracks at HEAD (tools/files.ts):
 * untracked and ignored files are as if they did not exist; a tracked symlink
 * is a file, a submodule stays hidden; the tracked set follows HEAD and the
 * clone's real directory; where git cannot answer, the working tree is listed.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { handleFileTool } from '../tools/files.js';
import { GIT_RUNS } from '../tools/tracked-files.js';
import { registry } from '../observability/metrics.js';
import type { ServerContext } from '../server.js';
import { tmp, makeRepo } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...a], { cwd: dir, stdio: 'pipe' }).toString();

let root = '';
let src = '';
let savedFlag: string | undefined;
let savedSources: string | undefined;

const ctx = (): ServerContext => ({
  projectName: 'tracked', directoryPath: src, indexReady: true, startedAt: 0,
  indexing: {
    status: 'idle', phase: null, message: null, percent: 0,
    startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
  },
});
const call = async (tool: string, args: Record<string, unknown>): Promise<Result> => {
  const r = await handleFileTool(tool, args, ctx());
  assert.ok(r, `${tool} not served`);
  return r as Result;
};
const text = (r: Result): string => r.content[0].text;
const ok = async (tool: string, args: Record<string, unknown>): Promise<string> => {
  const r = await call(tool, args);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
};
const err = async (tool: string, args: Record<string, unknown>): Promise<string> => {
  const r = await call(tool, args);
  assert.equal(r.isError, true, text(r));
  return text(r);
};
/** list_tree answer → its entry lines. */
const entries = (out: string): string[] => {
  const blank = out.indexOf('\n\n');
  return blank < 0 ? [] : out.slice(blank + 2).split('\n').map((l) => l.trimStart());
};
const put = (repo: string, rel: string, content = 'x\n'): void => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
};

const COMMITTED = {
  'README.md': 'readme\n',
  'package.json': '{}\n',
  '.gitignore': 'node_modules/\ndist/\n*.log\n',
  'src/a.ts': 'export const a = 1;\n',
  'src/deep/b.ts': 'export const b = 2;\n',
  'docs/guide.md': 'guide\n',
};
const JUNK = ['GRAPH_REPORT.md', 'graph.json', 'index_meta.json', 'profile.json'];

before(() => {
  savedFlag = process.env.CODE_SEARCH_FILE_TOOLS;
  savedSources = process.env.CODE_SEARCH_SOURCES_DIR;
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  root = tmp('cs-tracked-');
  src = join(root, 'sources');
  mkdirSync(src);
});
after(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedFlag === undefined) delete process.env.CODE_SEARCH_FILE_TOOLS; else process.env.CODE_SEARCH_FILE_TOOLS = savedFlag;
  if (savedSources === undefined) delete process.env.CODE_SEARCH_SOURCES_DIR; else process.env.CODE_SEARCH_SOURCES_DIR = savedSources;
});

describe('list_tree and read_file show only what git tracks', () => {
  it('untracked root files are not listed, and tracked entries are what they were without them', async () => {
    makeRepo(src, 'clean', COMMITTED);
    const dirty = makeRepo(src, 'dirty', COMMITTED);
    for (const f of JUNK) put(dirty, f);
    const want = entries(await ok('list_tree', { repo: 'clean' }));
    const got = entries(await ok('list_tree', { repo: 'dirty' }));
    assert.deepEqual(got, want);
    assert.ok(want.length === 5);
    for (const f of JUNK) assert.ok(!got.includes(f), `${f} listed`);
    const deep = await ok('list_tree', { repo: 'dirty', depth: 5 });
    for (const f of JUNK) assert.ok(!deep.includes(f), `${f} listed at depth 5`);
  });

  it('maxEntries equal to the tracked root entries: nothing tracked is pushed out, not truncated', async () => {
    const tracked = entries(await ok('list_tree', { repo: 'clean' }));
    const out = await ok('list_tree', { repo: 'dirty', maxEntries: tracked.length });
    assert.deepEqual(entries(out), tracked);
    assert.match(out, /truncated: no/);
  });

  it('an untracked file in a subdirectory and an untracked directory are hidden at every depth', async () => {
    const r = makeRepo(src, 'nested', COMMITTED);
    put(r, 'src/stray.ts');
    put(r, 'src/deep/stray2.ts');
    put(r, 'ghostdir/inner/f.txt');
    const all = await ok('list_tree', { repo: 'nested', depth: 10 });
    assert.deepEqual(entries(all), entries(await ok('list_tree', { repo: 'clean', depth: 10 })));
    assert.ok(!/stray|ghostdir/.test(all));
    assert.ok(!/ghostdir|stray/.test(await ok('list_tree', { repo: 'nested', path: 'src', depth: 10 })));
  });

  it('list_tree and read_file of an untracked path answer as for a path that does not exist', async () => {
    // An untracked path and a path that is missing from the same place: same answer, whatever the path says.
    const pairs: Array<[string, string]> = [
      ['ghostdir', 'nosuch'], ['ghostdir/inner', 'nosuch/inner'], ['src/stray.ts', 'src/nosuch.ts'], ['GRAPH_REPORT.md', 'nosuch.md'],
    ];
    for (const tool of ['list_tree', 'read_file']) {
      for (const [untracked, missing] of pairs) {
        const u = await err(tool, { repo: 'nested', path: untracked });
        const m = await err(tool, { repo: 'nested', path: missing });
        assert.equal(u.replaceAll(untracked, '<p>'), m.replaceAll(missing, '<p>'), `${tool} ${untracked}`);
        assert.match(u, /^(list_tree|read_file): Not found: /);
      }
    }
    assert.match(await err('read_file', { repo: 'nested', path: 'ghostdir/inner/f.txt' }), /Not found: nested\/ghostdir\/inner\/f\.txt\. See what the repo root holds/);
  });

  it('ignored files and directories on disk are hidden, and read_file does not serve them', async () => {
    const r = makeRepo(src, 'ignored', COMMITTED);
    put(r, 'node_modules/x.js');
    put(r, 'dist/out.js');
    put(r, 'debug.log');
    const out = await ok('list_tree', { repo: 'ignored', depth: 3 });
    assert.deepEqual(entries(out), entries(await ok('list_tree', { repo: 'clean', depth: 3 })));
    const missing = await err('read_file', { repo: 'ignored', path: 'nosuch' });
    assert.equal((await err('read_file', { repo: 'ignored', path: 'node_modules/x.js' })).replace('node_modules/x.js', 'nosuch'), missing);
    assert.equal((await err('read_file', { repo: 'ignored', path: 'debug.log' })).replace('debug.log', 'nosuch'), missing);
    assert.equal((await err('list_tree', { repo: 'ignored', path: 'dist' })).replace('dist', 'nosuch'), (await err('list_tree', { repo: 'ignored', path: 'nosuch' })));
  });

  it('read_file of a tracked file is unchanged', async () => {
    const out = await ok('read_file', { repo: 'dirty', path: 'src/deep/b.ts' });
    assert.match(out, /^# dirty\/src\/deep\/b\.ts\nLanguage: typescript · 1 lines · showing lines 1-1/);
    assert.match(out, /1\texport const b = 2;$/);
  });

  it('a tracked symlink is still listed as a file; a submodule stays hidden', async () => {
    const lib = makeRepo(root, 'libsrc', { 'l.txt': 'lib\n' });
    const r = makeRepo(src, 'links', { 'real.txt': 'real\n' });
    symlinkSync('real.txt', join(r, 'alias'));
    git(r, 'submodule', 'add', '-q', lib, 'lib');
    git(r, 'add', '-A');
    git(r, 'commit', '-q', '-m', 'link and submodule');
    assert.deepEqual(entries(await ok('list_tree', { repo: 'links', depth: 4 })), ['.gitmodules', 'alias', 'real.txt']);
    assert.match(await err('list_tree', { repo: 'links', path: 'lib' }), /submodule or an empty directory/);
    assert.match(await ok('read_file', { repo: 'links', path: 'alias' }), /1\treal\.txt$/);
  });

  it('a directory holding only a submodule is listed (git has its tree); the submodule itself is not, and naming it says what it is', async () => {
    const lib = makeRepo(root, 'libsrc2', { 'l.txt': 'lib\n' });
    const r = makeRepo(src, 'vendored', { 'a.txt': 'a\n' });
    git(r, 'submodule', 'add', '-q', lib, 'vendor/lib');
    git(r, 'commit', '-q', '-m', 'submodule under vendor');
    assert.deepEqual(entries(await ok('list_tree', { repo: 'vendored', depth: 4 })), ['vendor/', '.gitmodules', 'a.txt']);
    assert.match(await ok('list_tree', { repo: 'vendored', path: 'vendor' }), /0 entries/);
    assert.match(await err('list_tree', { repo: 'vendored', path: 'vendor/lib' }), /submodule or an empty directory/);
  });

  it('a new commit shows at once; a clone folder re-pointed at another clone shows that clone\'s files', async () => {
    const r = makeRepo(src, 'moving', COMMITTED);
    assert.ok(!entries(await ok('list_tree', { repo: 'moving' })).includes('later.txt'));
    put(r, 'later.txt');
    assert.ok(!entries(await ok('list_tree', { repo: 'moving' })).includes('later.txt'), 'untracked');
    git(r, 'add', 'later.txt');
    git(r, 'commit', '-q', '-m', 'later');
    assert.ok(entries(await ok('list_tree', { repo: 'moving' })).includes('later.txt'), 'new HEAD not served');
    assert.match(await ok('read_file', { repo: 'moving', path: 'later.txt' }), /1\tx$/);

    const a = makeRepo(src, 'va', { 'only-a.txt': 'a\n' });
    const b = makeRepo(src, 'vb', { 'only-b.txt': 'b\n' });
    put(b, 'untracked-b.txt');
    const link = join(src, 'swap');
    symlinkSync(a, link);
    assert.deepEqual(entries(await ok('list_tree', { repo: 'swap' })), ['only-a.txt']);
    rmSync(link);
    symlinkSync(b, link);
    assert.deepEqual(entries(await ok('list_tree', { repo: 'swap' })), ['only-b.txt']);
    await err('read_file', { repo: 'swap', path: 'untracked-b.txt' });
    rmSync(link);
  });

  it('where git cannot answer (a broken .git) the working tree is listed, as before', async () => {
    const d = join(src, 'plain');
    put(d, 'one.txt');
    put(d, 'sub/two.txt');
    mkdirSync(join(d, '.git'));
    assert.deepEqual(entries(await ok('list_tree', { repo: 'plain', depth: 2 })), ['sub/', 'sub/two.txt', 'one.txt']);
    assert.match(await ok('read_file', { repo: 'plain', path: 'sub/two.txt' }), /1\tx$/);
  });

  // Names with é: a character split between two reads of git's output would corrupt a path.
  it('a fallback is counted on every call and warned about once per clone directory', async () => {
    const d = join(src, 'broken');
    put(d, 'one.txt');
    mkdirSync(join(d, '.git'));
    const count = (): number => Number(/code_search_files_tracked_fallback_total\{reason="no_commit"\} (\d+)/.exec(registry.render())?.[1] ?? 0);
    const before = count();
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      await ok('list_tree', { repo: 'broken' });
      await ok('read_file', { repo: 'broken', path: 'one.txt' });
    } finally {
      console.error = orig;
    }
    assert.equal(count() - before, 2);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /^\[file-tools\] \S+broken: git could not list the tracked files \(no_commit\); list_tree and read_file fall back to the working tree for it$/);
  });

  it('a repo with no commit runs git once, not on every call (remembered for 30 s)', async () => {
    const d = join(src, 'nocommit');
    put(d, 'one.txt');
    git(d, 'init', '-q', '-b', 'main');
    const before = GIT_RUNS.count;
    for (let i = 0; i < 3; i++) await ok('read_file', { repo: 'nocommit', path: 'one.txt' });
    assert.equal(GIT_RUNS.count - before, 1);
  });

  it('a repo of 20,000 files answers a listing and a read at once (timing printed)', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20_000; i++) files[`d${i % 200}/g${i % 7}/fé${i}.txt`] = `${i}\n`;
    const big = makeRepo(src, 'big', files);
    put(big, 'GRAPH_REPORT.md');
    let t = Date.now();
    const first = await ok('list_tree', { repo: 'big', depth: 1 });
    const cold = Date.now() - t;
    t = Date.now();
    await ok('list_tree', { repo: 'big', path: 'd7/g3' });
    await ok('read_file', { repo: 'big', path: 'd199/g0/fé19999.txt'  /* last in git's output, past any 64 KiB cap, multi-byte names */ });
    const warm = Date.now() - t;
    console.log(`20k files: cold list_tree ${cold} ms, warm list_tree + read_file ${warm} ms`);
    assert.ok(!first.includes('GRAPH_REPORT.md'));
    assert.equal(entries(first).length, 200);
    await err('read_file', { repo: 'big', path: 'GRAPH_REPORT.md' });
    // Timings are printed above; the bounds are far from the measured ones (~0.3 s cold, ~20 ms warm), so a slow runner does not fail them.
    assert.ok(cold < 30_000 && warm < 10_000, `cold ${cold} ms, warm ${warm} ms`);
  });
});
