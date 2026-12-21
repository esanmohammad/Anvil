/**
 * read_file and list_tree (tools/files.ts) on temporary git repos built here:
 * the flag, the clone root, repo names, path safety, file content edge cases,
 * ranges and limits, the tree walk and its cut, metrics, and property tests on
 * random input (the seed is in every property failure; rerun with FILES_SEED=<seed>).
 */

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { FILE_LIMITS, handleFileTool, registerFileTools } from '../tools/files.js';
import { registry } from '../observability/metrics.js';
import type { ServerContext } from '../server.js';
import { tmp, makeRepo } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' }).toString();

let root = '';
let src = '';
const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR'];
const stash: Record<string, string | undefined> = {};
const DEFAULT_LIMITS = { ...FILE_LIMITS };

function ctx(directoryPath: string | null = src, indexReady = true): ServerContext {
  return {
    projectName: 'files',
    directoryPath,
    indexReady,
    startedAt: 0,
    indexing: {
      status: 'idle', phase: null, message: null, percent: 0,
      startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
    },
  };
}
const call = async (tool: string, args: Record<string, unknown>, c: ServerContext = ctx()): Promise<Result> => {
  const r = await handleFileTool(tool, args, c);
  assert.ok(r, `${tool} not served`);
  return r as Result;
};
const text = (r: Result): string => r.content[0].text;
const ok = async (tool: string, args: Record<string, unknown>, c?: ServerContext): Promise<string> => {
  const r = await call(tool, args, c);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
};
const fails = async (tool: string, args: Record<string, unknown>, re: RegExp, c?: ServerContext): Promise<string> => {
  const r = await call(tool, args, c);
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), re);
  return text(r);
};

/** read_file output → header lines, the numbered lines' text, and whether the file ends without \n. */
function parseRead(out: string, start = 1): { header: string[]; lines: string[]; next: number | null; nextByte: number | null; noEol: boolean } {
  const blank = out.indexOf('\n\n');
  const header = (blank < 0 ? out : out.slice(0, blank)).split('\n');
  const body = blank < 0 ? [] : out.slice(blank + 2).split('\n');
  const lines = body.map((l, i) => {
    const tab = l.indexOf('\t');
    assert.equal(l.slice(0, tab), String(start + i), `line numbering at ${i}`);
    return l.slice(tab + 1);
  });
  const next = /next startLine: (\d+)/.exec(header[1] ?? '');
  const inLine = /next: startLine (\d+), startByte (\d+)$/.exec(header[1] ?? '');
  return {
    header, lines,
    next: next ? Number(next[1]) : inLine ? Number(inLine[1]) : null,
    nextByte: inLine ? Number(inLine[2]) : null,
    noEol: header.includes('Note: no newline at end of file.'),
  };
}

/** list_tree output → entry lines without indentation. */
const treeEntries = (out: string): string[] => {
  const blank = out.indexOf('\n\n');
  return blank < 0 ? [] : out.slice(blank + 2).split('\n').map((l) => l.trimStart());
};

const BIG_LINES = 60_000;
const bigLine = (i: number): string => `L${String(i).padStart(6, '0')} ${'x'.repeat(32)}`;

before(() => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  root = tmp('cs-files-');
  src = join(root, 'sources');
  mkdirSync(src);
  writeFileSync(join(root, 'outside.txt'), 'secret\n');

  const many: Record<string, string> = {};
  for (let i = 0; i < 1200; i++) many[`many/f${String(i).padStart(4, '0')}.txt`] = `${i}\n`;
  const app = makeRepo(src, 'app', {
    'src/a.ts': 'export const a = 1;\nexport const b = 2;\nexport function c() {\n  return a + b;\n}\n',
    'empty.txt': '',
    'noeol.txt': 'one\ntwo',
    'crlf.txt': 'one\r\ntwo\r\n',
    'bom.txt': '﻿hello\nworld\n',
    'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    'bin.dat': Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]),
    'nul-first.txt': Buffer.concat([Buffer.from([0]), Buffer.from('text after a leading NUL\n')]),
    'model.bin': `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123456\n`,
    'min.js': `${'x'.repeat(3_000_000)}\nsecond line\n`,
    'big.txt': Array.from({ length: BIG_LINES }, (_, i) => bigLine(i + 1)).join('\n') + '\n',
    'two-k.txt': Array.from({ length: 2500 }, (_, i) => `row ${i + 1}`).join('\n') + '\n',
    'dir with space/file #1 %20 é.ts': 'spaces\n',
    'weird/[a]*?.ts': 'globby\n',
    'vendor/keep.txt': 'kept\n',
    'deep/d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/d11/leaf.txt': 'leaf\n',
    'z/b.txt': 'b\n', 'z/A.txt': 'A\n', 'z/_u.txt': 'u\n', 'z/a2/x.txt': 'x\n', 'z/B/y.txt': 'y\n',
    ...many,
  });
  symlinkSync('src/a.ts', join(app, 'link-in'));
  symlinkSync('../../outside.txt', join(app, 'link-out'));
  symlinkSync('loop2', join(app, 'loop1'));
  symlinkSync('loop1', join(app, 'loop2'));
  symlinkSync('src', join(app, 'linkdir'));
  git(app, 'add', '-A');
  git(app, 'commit', '-q', '-m', 'links');
  // What a depth-1 clone holds for a submodule: an empty directory; and a nested repo.
  mkdirSync(join(app, 'vendor', 'sub'));
  git(app, 'update-index', '--add', '--cacheinfo', `160000,${git(app, 'rev-parse', 'HEAD').trim()},vendor/sub`);
  git(app, 'commit', '-q', '-m', 'submodule');
  makeRepo(app, 'nested', { 'inner.txt': 'inner\n' });

  const orders = makeRepo(src, 'orders', { 'f.txt': 'acme orders\n' });
  git(orders, 'remote', 'add', 'origin', 'https://github.com/acme/orders.git');
  const prefixed = makeRepo(src, 'globex__orders', { 'f.txt': 'globex orders\n' });
  git(prefixed, 'remote', 'add', 'origin', 'git@github.com:globex/orders.git');
  mkdirSync(join(src, 'empty'));
  git(join(src, 'empty'), 'init', '-q');
  const noCheckout = makeRepo(src, 'nocheckout', { 'f.txt': 'gone\n' });
  rmSync(join(noCheckout, 'f.txt'));
  makeRepo(src, '.hidden', { 'f.txt': 'dot folder\n' });
  makeRepo(src, 'prop', { 'seed.txt': 'seed\n' });
});

after(() => {
  rmSync(root, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
});

afterEach(() => Object.assign(FILE_LIMITS, DEFAULT_LIMITS));

describe('feature flag CODE_SEARCH_FILE_TOOLS', () => {
  it('off (unset, 0, true): nothing listed, nothing served', async () => {
    try {
      for (const v of [undefined, '0', 'true']) {
        if (v === undefined) delete process.env.CODE_SEARCH_FILE_TOOLS;
        else process.env.CODE_SEARCH_FILE_TOOLS = v;
        assert.deepEqual(registerFileTools(), [], String(v));
        assert.equal(await handleFileTool('read_file', { repo: 'app', path: 'src/a.ts' }, ctx()), null, String(v));
        assert.equal(await handleFileTool('list_tree', { repo: 'app' }, ctx()), null, String(v));
      }
    } finally {
      process.env.CODE_SEARCH_FILE_TOOLS = '1';
    }
  });

  it('on (1): read_file and list_tree listed and served; other names left to other handlers', async () => {
    assert.deepEqual(registerFileTools().map((t) => t.name), ['read_file', 'list_tree']);
    assert.equal(await handleFileTool('search_code', { query: 'x' }, ctx()), null);
  });
});

describe('clone root', () => {
  it('unknown (no CODE_SEARCH_SOURCES_DIR, index not run yet): a plain "sources not available yet"', async () => {
    await fails('read_file', { repo: 'app', path: 'src/a.ts' }, /sources not available yet/, ctx(null));
    await fails('list_tree', { repo: 'app' }, /sources not available yet/, ctx(null));
  });

  it('CODE_SEARCH_SOURCES_DIR first, then ctx.directoryPath', async () => {
    process.env.CODE_SEARCH_SOURCES_DIR = src;
    assert.match(await ok('read_file', { repo: 'app', path: 'src/a.ts' }, ctx(null)), /export const a/);
    process.env.CODE_SEARCH_SOURCES_DIR = join(root, 'not-there');
    assert.match(await ok('read_file', { repo: 'app', path: 'src/a.ts' }, ctx(src)), /export const a/);
    await fails('read_file', { repo: 'app', path: 'src/a.ts' }, /sources not available yet/, ctx(null));
    delete process.env.CODE_SEARCH_SOURCES_DIR;
  });

  it('does not need the index: serves while the index is not ready', async () => {
    assert.match(await ok('list_tree', { repo: 'app' }, ctx(src, false)), /src\//);
  });
});

describe('repo names', () => {
  it('name, org/name and github.com/org/name are the same repo, in any case', async () => {
    const want = await ok('read_file', { repo: 'app', path: 'src/a.ts' });
    for (const repo of ['APP', 'App', ' app ', 'app/']) assert.equal(await ok('read_file', { repo, path: 'src/a.ts' }), want, repo);
    const orders = await ok('read_file', { repo: 'acme/orders', path: 'f.txt' });
    assert.match(orders, /acme orders/);
    for (const repo of ['ACME/orders', 'acme/ORDERS', 'github.com/acme/orders', 'GitHub.com/acme/orders/', 'GITHUB.COM/Acme/Orders', 'https://github.com/acme/orders.git']) {
      assert.equal(await ok('read_file', { repo, path: 'f.txt' }), orders, repo);
    }
  });

  it('a name held by two orgs: each by org/name, github.com/org/name or its folder name, in any case', async () => {
    for (const repo of ['globex/orders', 'github.com/globex/orders', 'globex__orders', 'Globex__Orders', 'GLOBEX/orders']) {
      assert.match(await ok('read_file', { repo, path: 'f.txt' }), /globex orders/, repo);
    }
  });

  it('a bare name held by two orgs is ambiguous (repo_ambiguous), naming both', async () => {
    for (const repo of ['orders', 'ORDERS']) {
      const out = await fails('read_file', { repo, path: 'f.txt' }, /^read_file: Ambiguous repo/);
      assert.match(out, /it names github\.com\/globex\/orders \(folder globex__orders\) and github\.com\/acme\/orders \(folder orders\)\. Give org\/name or the folder name\.$/);
      await fails('list_tree', { repo }, /Ambiguous repo/);
    }
  });

  it('org/name whose clone belongs to another org is refused, naming the clone', async () => {
    await fails('read_file', { repo: 'initech/orders', path: 'f.txt' }, /acme\/orders/);
  });

  it('a clone with no origin URL and no <org>__ prefix answers its bare name only; any org/name for it is unknown', async () => {
    assert.match(await ok('read_file', { repo: 'app', path: 'src/a.ts' }), /export const a/);
    for (const repo of ['EVIL/app', 'acme/app', 'github.com/EVIL/app']) {
      await fails('read_file', { repo, path: 'src/a.ts' }, /^read_file: Unknown repo "[^"]+": app is indexed as github\.com\/\?\/app \(folder app\)\.$/);
      await fails('list_tree', { repo }, /^list_tree: Unknown repo/);
    }
  });

  it('a clone folder that is a symlink to a directory outside the clone root is refused; one to a clone inside it is served', async () => {
    const other = makeRepo(root, 'other-outside', { 'o.txt': 'OTHERREPO-SECRET\n' }); // root holds the clone root (src): outside it
    symlinkSync(other, join(src, 'linkedrepo'));
    symlinkSync(join(src, 'app'), join(src, 'applink'));
    try {
      const refused = /^(read_file|list_tree): Repo folder linkedrepo does not resolve to a directory inside the clone root: refused\.$/;
      assert.doesNotMatch(await fails('read_file', { repo: 'linkedrepo', path: 'o.txt' }, refused), /SECRET/);
      await fails('list_tree', { repo: 'linkedrepo' }, refused);
      assert.match(await ok('read_file', { repo: 'applink', path: 'src/a.ts' }), /export const a/);
    } finally {
      rmSync(join(src, 'linkedrepo'));
      rmSync(join(src, 'applink'));
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('unknown: an error listing close matches, or saying there are none', async () => {
    await fails('read_file', { repo: 'order', path: 'f.txt' }, /Unknown repo "order"\. Close matches: .*orders/);
    await fails('list_tree', { repo: 'github.com/acme/ordres' }, /Close matches: .*orders/);
    await fails('list_tree', { repo: 'qqqqqqqqqqqq' }, /no indexed repo has a similar name/);
  });

  it('a name with slashes that does not resolve is unknown', async () => {
    await fails('list_tree', { repo: 'a/b/orders' }, /Unknown repo/);
    await fails('list_tree', { repo: 'gitlab.com/acme/orders' }, /Unknown repo/);
    await fails('list_tree', { repo: '../orders' }, /Unknown repo/);
  });

  it('follows the indexer: a dot folder with a .git is an indexed repo', async () => {
    assert.match(await ok('read_file', { repo: '.hidden', path: 'f.txt' }), /^# \.hidden\/f\.txt/);
  });

  it('empty repository: an empty listing, not an error; read_file says why nothing is there', async () => {
    assert.match(await ok('list_tree', { repo: 'empty' }), /0 entries · empty is an empty repository/);
    await fails('read_file', { repo: 'empty', path: 'README.md' }, /empty is an empty repository/);
  });

  it('a clone with commits but no checkout is an error, not an empty listing', async () => {
    await fails('list_tree', { repo: 'nocheckout' }, /no files checked out/);
    await fails('read_file', { repo: 'nocheckout', path: 'f.txt' }, /no files checked out/);
  });
});

describe('path safety', () => {
  it('.. that leaves the repo is refused; .. that stays inside is resolved', async () => {
    await fails('read_file', { repo: 'app', path: '../orders/f.txt' }, /leaves the repo root/);
    await fails('read_file', { repo: 'app', path: 'src/../../orders/f.txt' }, /leaves the repo root/);
    await fails('list_tree', { repo: 'app', path: '..' }, /leaves the repo root/);
    assert.match(await ok('read_file', { repo: 'app', path: 'src/../src/a.ts' }), /^# app\/src\/a\.ts/);
  });

  it('absolute paths and NUL are refused', async () => {
    await fails('read_file', { repo: 'app', path: '/etc/passwd' }, /absolute path/);
    await fails('list_tree', { repo: 'app', path: '/' }, /absolute path/);
    await fails('read_file', { repo: 'app', path: 'src/a.ts\0x' }, /NUL/);
  });

  it('.git is never served, whatever its case, and never listed', async () => {
    for (const path of ['.git/config', '.GIT/config', 'src/../.git/HEAD', 'nested/.git/config']) {
      await fails('read_file', { repo: 'app', path }, /inside \.git/, );
    }
    await fails('list_tree', { repo: 'app', path: '.git' }, /inside \.git/);
    const all = treeEntries(await ok('list_tree', { repo: 'app', depth: 10, maxEntries: 10000 }));
    assert.ok(all.length > 1200);
    assert.ok(!all.some((e) => e.split('/').some((s) => s.toLowerCase() === '.git')), 'a .git entry was listed');
  });

  it('a symlink pointing outside the repo is refused, never followed', async () => {
    const t = await fails('read_file', { repo: 'app', path: 'link-out' }, /outside the repo: refused/);
    assert.doesNotMatch(t, /secret/);
    await fails('list_tree', { repo: 'app', path: 'link-out' }, /outside the repo: refused/);
  });

  it('a symlink inside the repo reads as its target path, as git stores it', async () => {
    const p = parseRead(await ok('read_file', { repo: 'app', path: 'link-in' }));
    assert.deepEqual(p.lines, ['src/a.ts']);
    assert.ok(p.noEol);
    assert.ok(p.header.some((h) => /symlink to src\/a\.ts/.test(h)));
  });

  it('a path through a symlinked directory is refused, naming the real path', async () => {
    await fails('read_file', { repo: 'app', path: 'linkdir/a.ts' }, /symlinks are not followed.*src/);
  });

  it('a symlink loop answers at once with the link text', async () => {
    assert.deepEqual(parseRead(await ok('read_file', { repo: 'app', path: 'loop1' })).lines, ['loop2']);
    const top = treeEntries(await ok('list_tree', { repo: 'app' }));
    assert.ok(top.includes('loop1') && top.includes('loop2') && top.includes('linkdir'), 'symlinks list as files');
  });
});

describe('file content', () => {
  it('binary (a NUL after offset 0) is refused with its size', async () => {
    await fails('read_file', { repo: 'app', path: 'bin.dat' }, /binary file \(7 bytes\)/);
  });

  it('a NUL only at offset 0 is not binary (the grep index\'s rule)', async () => {
    assert.match(await ok('read_file', { repo: 'app', path: 'nul-first.txt' }), /text after a leading NUL/);
  });

  it('empty file: 0 lines, not an error', async () => {
    assert.match(await ok('read_file', { repo: 'app', path: 'empty.txt' }), /0 lines \(empty file\)/);
  });

  it('no newline at the end is stated', async () => {
    const p = parseRead(await ok('read_file', { repo: 'app', path: 'noeol.txt' }));
    assert.deepEqual(p.lines, ['one', 'two']);
    assert.ok(p.noEol);
    assert.ok(!parseRead(await ok('read_file', { repo: 'app', path: 'src/a.ts' })).noEol);
  });

  it('CRLF and a byte-order mark are kept as they are', async () => {
    assert.deepEqual(parseRead(await ok('read_file', { repo: 'app', path: 'crlf.txt' })).lines, ['one\r', 'two\r']);
    assert.deepEqual(parseRead(await ok('read_file', { repo: 'app', path: 'bom.txt' })).lines, ['﻿hello', 'world']);
  });

  it('invalid UTF-8 is shown with U+FFFD and said so', async () => {
    const out = await ok('read_file', { repo: 'app', path: 'latin1.txt' });
    assert.match(out, /not valid UTF-8/);
    assert.deepEqual(parseRead(out).lines, ['caf�']);
  });

  it('a single multi-megabyte line is read in parts with startByte, said so, and then the next line', async () => {
    const out = await ok('read_file', { repo: 'app', path: 'min.js' });
    assert.match(out, /line 1 is 3,000,000 bytes, over the 200,000 bytes one call returns: showing bytes 0-200,000 of it; continue with startLine 1, startByte 200000/);
    let p = parseRead(out);
    assert.equal(p.lines[0].length, 200_000);
    assert.deepEqual([p.next, p.nextByte], [1, 200_000]);
    let line = p.lines[0];
    let calls = 1;
    while (p.nextByte !== null) {
      const at: number = p.nextByte;
      const part = await ok('read_file', { repo: 'app', path: 'min.js', startLine: 1, startByte: at });
      assert.match(part, new RegExp(`Note: line 1 shown from byte ${at.toLocaleString('en-US')}\\.`));
      p = parseRead(part);
      line += p.lines[0];
      calls++;
    }
    assert.equal(calls, 15);
    assert.equal(line, 'x'.repeat(3_000_000));
    assert.equal(p.next, 2, 'the last part of line 1 points at line 2');
    assert.deepEqual(parseRead(await ok('read_file', { repo: 'app', path: 'min.js', startLine: 2 }), 2).lines, ['second line']);
    await fails('read_file', { repo: 'app', path: 'min.js', startLine: 1, startByte: 3_000_000 }, /startByte 3,000,000 is past the end of line 1 of app\/min\.js, which has 3,000,000 bytes/);
    await fails('read_file', { repo: 'app', path: 'min.js', startLine: 2, startByte: 11 }, /past the end of line 2/);
    await fails('read_file', { repo: 'app', path: 'min.js', startByte: -1 }, /"startByte" must be at least 0/);
  });

  it('startByte continues a line cut on a character boundary, so the parts join to the line', async () => {
    FILE_LIMITS.maxReadBytes = 4;
    const parts: string[] = [];
    let at = 0;
    for (;;) {
      const p = parseRead(await ok('read_file', { repo: 'app', path: 'dir with space/file #1 %20 é.ts', startLine: 1, startByte: at }));
      parts.push(p.lines[0]);
      if (p.nextByte === null) break;
      at = p.nextByte;
    }
    assert.equal(parts.join(''), 'spaces');
    FILE_LIMITS.maxReadBytes = 5;
    const multi: string[] = [];
    at = 0;
    for (;;) {
      const p = parseRead(await ok('read_file', { repo: 'app', path: 'bom.txt', startLine: 1, startByte: at }));
      multi.push(p.lines[0]);
      assert.ok(!p.lines[0].includes('\uFFFD'), 'a character was cut in half');
      if (p.nextByte === null) break;
      at = p.nextByte;
    }
    assert.equal(multi.join(''), '\uFEFFhello');
  });

  it('a file over the grep size limit (2 MiB) is still read, in ranges', async () => {
    const out = await ok('read_file', { repo: 'app', path: 'big.txt', startLine: BIG_LINES - 9 });
    assert.match(out, /60,000 lines · showing lines 59991-60000$/m);
    assert.deepEqual(parseRead(out, BIG_LINES - 9).lines, Array.from({ length: 10 }, (_, i) => bigLine(BIG_LINES - 9 + i)));
  });

  it('a Git LFS pointer is served as the pointer, and said so', async () => {
    assert.match(await ok('read_file', { repo: 'app', path: 'model.bin' }), /Git LFS pointer/);
  });

  it('names with spaces, #, %, non-ASCII and glob characters', async () => {
    assert.match(await ok('read_file', { repo: 'app', path: 'dir with space/file #1 %20 é.ts' }), /\n1\tspaces$/);
    assert.match(await ok('read_file', { repo: 'app', path: 'weird/[a]*?.ts' }), /\n1\tglobby$/);
    assert.ok(treeEntries(await ok('list_tree', { repo: 'app', path: 'weird' })).includes('weird/[a]*?.ts'));
  });

  it('a directory to read_file and a file to list_tree point at the other tool', async () => {
    await fails('read_file', { repo: 'app', path: 'src' }, /is a directory.*list_tree.*path: "src"/);
    await fails('read_file', { repo: 'app', path: '.' }, /is a directory/);
    await fails('list_tree', { repo: 'app', path: 'src/a.ts' }, /is a file.*read_file/);
  });

  it('a trailing slash is ignored', async () => {
    assert.equal(await ok('list_tree', { repo: 'app', path: 'src/' }), await ok('list_tree', { repo: 'app', path: 'src' }));
  });

  it('a missing path suggests list_tree on the deepest directory that exists', async () => {
    await fails('read_file', { repo: 'app', path: 'src/nope/x.ts' }, /Not found: app\/src\/nope\/x\.ts\. See what src\/ holds with list_tree \(repo: "app", path: "src"\)/);
    await fails('read_file', { repo: 'app', path: 'nope.ts' }, /See what the repo root holds with list_tree/);
    await fails('read_file', { repo: 'app', path: 'src/a.ts/x' }, /Not found/);
  });

  it('a submodule (a gitlink; an empty directory in the clone) and a nested repo (untracked) are not listed; listing the submodule says what it is, the untracked repo is not found', async () => {
    const top = treeEntries(await ok('list_tree', { repo: 'app', depth: 2, maxEntries: 10000 }));
    assert.ok(top.includes('vendor/') && top.includes('vendor/keep.txt'));
    assert.ok(!top.includes('vendor/sub/') && !top.includes('nested/'), top.join('\n'));
    await fails('list_tree', { repo: 'app', path: 'vendor/sub' }, /submodule or an empty directory/);
    await fails('list_tree', { repo: 'app', path: 'nested' }, /^list_tree: Not found: app\/nested\./);
  });
});

describe('read_file ranges and limits', () => {
  it('default range: 2,000 lines, then the next startLine', async () => {
    const out = await ok('read_file', { repo: 'app', path: 'two-k.txt' });
    assert.match(out, /2,500 lines · showing lines 1-2000 · next startLine: 2001/);
    assert.equal(parseRead(out).lines.length, 2000);
    const rest = await ok('read_file', { repo: 'app', path: 'two-k.txt', startLine: 2001 });
    assert.match(rest, /showing lines 2001-2500$/m);
    assert.doesNotMatch(rest, /next startLine/);
  });

  it('a range over the cap returns 2,000 lines and says so', async () => {
    const out = await ok('read_file', { repo: 'app', path: 'two-k.txt', startLine: 1, endLine: 2500 });
    assert.match(out, /showing lines 1-2000 · next startLine: 2001/);
    assert.match(out, /at most 2,000 lines per call/);
  });

  it('startLine past the end and endLine before startLine are errors; endLine past the end is clamped', async () => {
    await fails('read_file', { repo: 'app', path: 'src/a.ts', startLine: 6 }, /startLine 6 is past the end of app\/src\/a\.ts, which has 5 lines/);
    await fails('read_file', { repo: 'app', path: 'empty.txt', startLine: 2 }, /past the end/);
    await fails('read_file', { repo: 'app', path: 'link-in', startLine: 2 }, /past the end/);
    await fails('read_file', { repo: 'app', path: 'src/a.ts', startLine: 3, endLine: 2 }, /endLine 2 is before startLine 3/);
    assert.match(await ok('read_file', { repo: 'app', path: 'src/a.ts', startLine: 4, endLine: 99 }), /5 lines · showing lines 4-5$/m);
  });

  it('output cut exactly at the byte limit: whole lines up to it, then the next startLine', async () => {
    const three = Buffer.byteLength('export const a = 1;\nexport const b = 2;\nexport function c() {\n');
    FILE_LIMITS.maxReadBytes = three;
    let p = parseRead(await ok('read_file', { repo: 'app', path: 'src/a.ts' }));
    assert.equal(p.lines.length, 3);
    assert.equal(p.next, 4);
    assert.ok(p.header.some((h) => /stopped at/.test(h)));
    FILE_LIMITS.maxReadBytes = three - 1;
    p = parseRead(await ok('read_file', { repo: 'app', path: 'src/a.ts' }));
    assert.equal(p.lines.length, 2);
    assert.equal(p.next, 3);
  });

  it('a call that reaches its time limit stops and says so', async () => {
    FILE_LIMITS.timeoutMs = -1;
    await fails('read_file', { repo: 'app', path: 'src/a.ts' }, /stopped after/);
    await fails('list_tree', { repo: 'app' }, /stopped after/);
  });

  it('a ref other than the default branch, with no ref cache configured, says so; the clone\'s own default branch is served (ref-tools.test.ts has the rest)', async () => {
    await fails('read_file', { repo: 'app', path: 'src/a.ts', ref: 'v1.0.0' }, /^read_file: app has no GitHub origin: "v1\.0\.0" cannot be fetched, and only its default branch is served\.$/);
    await fails('list_tree', { repo: 'app', ref: 'v1.0.0' }, /^list_tree: app has no GitHub origin/);
    await fails('read_file', { repo: 'acme/orders', path: 'f.txt', ref: 'v1.0.0' }, /^read_file: "v1\.0\.0" is not the default branch of orders \(main\), and this server serves only the default branch \(no ref cache configured\)\.$/);
  });
});

describe('list_tree walk', () => {
  it('directories first, then names ignoring case; directories end in /, indented by depth', async () => {
    const out = await ok('list_tree', { repo: 'app', path: 'z', depth: 2 });
    assert.equal(out.slice(out.indexOf('\n\n') + 2), ['z/a2/', '  z/a2/x.txt', 'z/B/', '  z/B/y.txt', 'z/_u.txt', 'z/A.txt', 'z/b.txt'].join('\n'));
    assert.match(out, /^# app\/z\n7 entries · depth 2 · truncated: no$/m);
  });

  it('depth at both ends', async () => {
    assert.deepEqual(treeEntries(await ok('list_tree', { repo: 'app', path: 'deep', depth: 1 })), ['deep/d1/']);
    const ten = treeEntries(await ok('list_tree', { repo: 'app', path: 'deep', depth: 10 }));
    assert.equal(ten.length, 10);
    assert.equal(ten.at(-1), 'deep/d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/');
  });

  it('maxEntries at both ends, and truncated only when an entry was left out', async () => {
    const one = await ok('list_tree', { repo: 'app', path: 'many', maxEntries: 1 });
    assert.match(one, /1 entries · depth 1 · truncated: yes, stopped at maxEntries 1/);
    assert.deepEqual(treeEntries(one), ['many/f0000.txt']);
    const all = await ok('list_tree', { repo: 'app', path: 'many', maxEntries: 10000 });
    assert.match(all, /1,200 entries · depth 1 · truncated: no/);
    assert.match(await ok('list_tree', { repo: 'app', path: 'many', maxEntries: 1200 }), /truncated: no/);
    assert.match(await ok('list_tree', { repo: 'app', path: 'many', maxEntries: 1199 }), /truncated: yes/);
    assert.match(await ok('list_tree', { repo: 'app', path: 'many' }), /1,000 entries · depth 1 · truncated: yes, stopped at maxEntries 1,000/);
  });

  it('stops at maxTreeChars of entries, breadth-first, and says so', async () => {
    const full = treeEntries(await ok('list_tree', { repo: 'app', path: 'z', depth: 2 }));
    const bfs = ['z/a2/', 'z/B/', 'z/_u.txt', 'z/A.txt', 'z/b.txt', '  z/a2/x.txt', '  z/B/y.txt'];
    const size = (lines: string[]) => lines.reduce((a, l) => a + l.length + 1, 0);
    for (let k = 0; k <= bfs.length; k++) {
      FILE_LIMITS.maxTreeChars = size(bfs.slice(0, k));
      const out = await ok('list_tree', { repo: 'app', path: 'z', depth: 2 });
      const got = out.slice(out.indexOf('\n\n') + 2);
      if (k === bfs.length) {
        assert.match(out, /truncated: no/);
        assert.equal(treeEntries(out).length, full.length);
        continue;
      }
      assert.match(out, new RegExp(`${k} entries · depth 2 · truncated: yes, stopped at ${FILE_LIMITS.maxTreeChars} characters of entries`));
      assert.ok(k === 0 || got.length + 1 <= FILE_LIMITS.maxTreeChars, `${got.length} > ${FILE_LIMITS.maxTreeChars}`);
      assert.deepEqual(treeEntries(out).sort(), bfs.slice(0, k).map((e) => e.trimStart()).sort());
    }
  });

  it('a maximal call stays within the size cap', async () => {
    FILE_LIMITS.maxTreeChars = 2_000;
    const out = await ok('list_tree', { repo: 'app', depth: 10, maxEntries: 10000 });
    assert.match(out, /truncated: yes, stopped at 2,000 characters of entries/);
    assert.ok(out.length < 2_000 + 300, `${out.length} characters`);
  });

  it('the cut is breadth-first: every shallower entry before any deeper one', async () => {
    const level1 = treeEntries(await ok('list_tree', { repo: 'app', path: 'z' }));
    const cut = treeEntries(await ok('list_tree', { repo: 'app', path: 'z', depth: 2, maxEntries: level1.length }));
    assert.deepEqual(cut, level1);
  });

  it('includeFiles / includeDirectories; both off lists nothing, which is not an error', async () => {
    assert.deepEqual(treeEntries(await ok('list_tree', { repo: 'app', path: 'z', depth: 2, includeFiles: false })), ['z/a2/', 'z/B/']);
    assert.deepEqual(treeEntries(await ok('list_tree', { repo: 'app', path: 'z', depth: 2, includeDirectories: false })),
      ['  z/a2/x.txt', '  z/B/y.txt', 'z/_u.txt', 'z/A.txt', 'z/b.txt'].map((s) => s.trimStart()));
    assert.match(await ok('list_tree', { repo: 'app', path: 'z', includeFiles: false, includeDirectories: false }), /^# app\/z\n0 entries/);
    assert.match(await ok('list_tree', { repo: 'app', path: 'many', includeFiles: false }), /0 entries/);
  });
});

describe('concurrency and metrics', () => {
  it('many reads of the same file at once all get the same answer', async () => {
    const outs = await Promise.all(Array.from({ length: 50 }, () => ok('read_file', { repo: 'app', path: 'two-k.txt', startLine: 7 })));
    assert.equal(new Set(outs).size, 1);
  });

  it('a cap of their own: beyond the limit calls queue, beyond the queue they are told busy', async () => {
    FILE_LIMITS.concurrency = 2;
    FILE_LIMITS.queue = 3;
    const outs = await Promise.all(Array.from({ length: 8 }, () => call('read_file', { repo: 'app', path: 'src/a.ts' })));
    const busy = outs.filter((r) => r.isError);
    assert.equal(busy.length, 3, outs.map(text).join('\n'));
    for (const r of busy) assert.match(text(r), /^read_file: busy: 2 file-tool calls are running in this process and 3 are waiting\. Retry shortly\.$/);
    assert.ok(outs.slice(0, 5).every((r) => !r.isError && /export const a/.test(text(r))));
  });

  it('a queued call whose client went away leaves the queue', async () => {
    FILE_LIMITS.concurrency = 1;
    const ctrl = new AbortController();
    const first = handleFileTool('read_file', { repo: 'app', path: 'src/a.ts' }, ctx());
    const second = handleFileTool('read_file', { repo: 'app', path: 'src/a.ts' }, ctx(), ctrl.signal);
    ctrl.abort();
    assert.match(text((await second) as Result), /^read_file: cancelled by the client\.$/);
    assert.match(text((await first) as Result), /export const a/);
  });

  it('records request count, errors and duration under each tool\'s own label', async () => {
    await ok('read_file', { repo: 'app', path: 'src/a.ts' });
    await fails('read_file', { repo: 'app', path: 'nope' }, /Not found/);
    await ok('list_tree', { repo: 'app' });
    const body = registry.render();
    for (const mode of ['read_file', 'list_tree']) {
      assert.match(body, new RegExp(`code_search_queries_total\\{mode="${mode}",outcome="ok"\\} \\d+`));
      assert.match(body, new RegExp(`code_search_query_duration_seconds_count\\{mode="${mode}"\\} \\d+`));
    }
    assert.match(body, /code_search_queries_total\{mode="read_file",outcome="error"\} \d+/);
    assert.match(body, /code_search_errors_total\{kind="read_file"\} \d+/);
  });
});

// ---------------------------------------------------------------------------
// Properties on random input
// ---------------------------------------------------------------------------

const SEED = Number(process.env.FILES_SEED ?? Math.floor(Math.random() * 2 ** 31));
/** mulberry32: a small seeded PRNG. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ALPHABET = ['a', 'b', 'Z', ' ', '\t', '{', '}', '"', '\\', '$', '`', '-', '#', '%', 'é', 'ß', 'İ', '日', '😀', '\r'];

/** Random text: 0-300 lines of 0-120 characters, sometimes no trailing newline. */
function randomText(r: () => number): string {
  const lines = Array.from({ length: Math.floor(r() * 300) }, () =>
    Array.from({ length: Math.floor(r() * 120) }, () => ALPHABET[Math.floor(r() * ALPHABET.length)]).join(''));
  return lines.join('\n') + (lines.length > 0 && r() < 0.7 ? '\n' : '');
}

/**
 * Lines start..end (end: to the end of the file) through read_file, following
 * the header's next startLine, and startByte inside a line longer than a call
 * returns (its parts joined); whether the file ends without a newline.
 */
async function readLines(path: string, start: number, end?: number): Promise<{ lines: string[]; noEol: boolean }> {
  const lines: string[] = [];
  let noEol = false;
  let startByte = 0;
  for (;;) {
    const out = await ok('read_file', { repo: 'prop', path, startLine: start, ...(end ? { endLine: end } : {}), ...(startByte ? { startByte } : {}) });
    if (/0 lines \(empty file\)/.test(out)) return { lines, noEol: false };
    const p = parseRead(out, start);
    assert.ok(p.lines.length > 0, `${path}: nothing from line ${start} byte ${startByte}`);
    if (startByte > 0) lines[lines.length - 1] += p.lines[0];
    lines.push(...(startByte > 0 ? p.lines.slice(1) : p.lines));
    noEol = p.noEol;
    if (p.next === null || (end && p.next > end)) break;
    startByte = p.nextByte ?? 0;
    start = p.next;
  }
  return { lines, noEol };
}

/** The whole file through read_file. */
async function readAll(path: string): Promise<string> {
  const { lines, noEol } = await readLines(path, 1);
  return lines.length === 0 ? '' : lines.join('\n') + (noEol ? '' : '\n');
}

describe(`properties (seed ${SEED}; rerun with FILES_SEED=${SEED})`, () => {
  const r = rng(SEED);
  const fail = (msg: string) => `seed ${SEED}: ${msg}`;

  it('reading in ranges and joining equals reading whole, equals the bytes on disk (any byte cap, lines longer than it too)', async () => {
    const repo = join(src, 'prop');
    for (let i = 0; i < 150; i++) {
      FILE_LIMITS.maxReadBytes = DEFAULT_LIMITS.maxReadBytes;
      const content = randomText(r);
      const file = `p${i}.txt`;
      writeFileSync(join(repo, file), content);
      git(repo, 'add', file); // only what is committed is served
      git(repo, 'commit', '-q', '-m', file);
      const longest = Math.max(1, ...content.split('\n').map((l) => Buffer.byteLength(l) + 1));
      const pick = r();
      // A cap that fits every line, or one some lines are longer than (at least 4 bytes: one character).
      if (pick < 0.4) FILE_LIMITS.maxReadBytes = longest + Math.floor(r() * 2000);
      else if (pick < 0.8) FILE_LIMITS.maxReadBytes = 4 + Math.floor(r() * longest);
      const whole = await readAll(file);
      assert.equal(whole, readFileSync(join(repo, file), 'utf-8'), fail(`${file}: whole read differs from disk`));
      const total = content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
      if (total === 0) continue;
      // Random cut points → consecutive ranges, each read with startLine/endLine (following next startLine).
      const cuts = [...new Set(Array.from({ length: Math.floor(r() * 6) }, () => 1 + Math.floor(r() * total)))].sort((a, b) => a - b);
      const bounds = [1, ...cuts.filter((c) => c > 1), total + 1];
      const pieces: string[] = [];
      let noEol = false;
      for (let k = 0; k < bounds.length - 1; k++) {
        const got = await readLines(file, bounds[k], bounds[k + 1] - 1);
        assert.equal(got.lines.length, bounds[k + 1] - bounds[k], fail(`${file}: range ${bounds[k]}-${bounds[k + 1] - 1}`));
        pieces.push(...got.lines);
        noEol = got.noEol;
      }
      assert.equal(pieces.join('\n') + (noEol ? '' : '\n'), whole, fail(`${file}: ranges ${bounds.join(',')} joined differ from the whole`));
    }
  });

  it('list_tree to depth 10 lists exactly what git has in the commit (git ls-tree as the oracle)', async () => {
    const names = ['a', 'B', 'c d', 'é', 'x.ts', '_y', 'Z.md', '#k', '%p', '日本'];
    for (let i = 0; i < 15; i++) {
      const files: Record<string, string> = {};
      const n = 1 + Math.floor(r() * 40);
      for (let f = 0; f < n; f++) {
        const depth = 1 + Math.floor(r() * 4);
        const path = Array.from({ length: depth }, () => names[Math.floor(r() * names.length)]).join('/');
        if (!Object.keys(files).some((p) => p.startsWith(`${path}/`) || path.startsWith(`${p}/`))) files[path] = `${f}\n`;
      }
      const repo = makeRepo(src, `tree${i}`, files);
      const oracle = git(repo, '-c', 'core.quotePath=false', 'ls-tree', '-r', '-t', '--name-only', 'HEAD').split('\n').filter(Boolean);
      const types = new Map(git(repo, '-c', 'core.quotePath=false', 'ls-tree', '-r', '-t', 'HEAD').split('\n').filter(Boolean)
        .map((l) => { const [meta, p] = l.split('\t'); return [p, meta.split(' ')[1]]; }));
      const want = oracle.map((p) => (types.get(p) === 'tree' ? `${p}/` : p)).sort();
      const got = treeEntries(await ok('list_tree', { repo: `tree${i}`, depth: 10, maxEntries: 10000 })).sort();
      assert.deepEqual(got, want, fail(`tree${i}`));
    }
  });

  it('the same call twice gives the same answer', async () => {
    const paths = ['src/a.ts', 'two-k.txt', 'crlf.txt', 'z', 'deep', 'many', 'nope', 'link-in'];
    for (let i = 0; i < 60; i++) {
      const path = paths[Math.floor(r() * paths.length)];
      const args = r() < 0.5
        ? { repo: 'app', path, startLine: 1 + Math.floor(r() * 3000) }
        : { repo: 'app', path, depth: 1 + Math.floor(r() * 10), maxEntries: 1 + Math.floor(r() * 50) };
      const tool = 'startLine' in args ? 'read_file' : 'list_tree';
      const a = await call(tool, args);
      const b = await call(tool, args);
      assert.deepEqual(b, a, fail(`${tool} ${JSON.stringify(args)}`));
    }
  });
});
