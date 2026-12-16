/**
 * grep_code (tools/grep.ts) through its handler, on a real zoekt-webserver
 * over git repos built here (_zoekt.ts; skipped with the reason when the
 * binaries are missing, build them with scripts/build-zoekt.sh): the flag and
 * settings, repo names, edge cases for patterns, content,
 * paths, repos, ranges, server state, concurrency and filters, the Zoekt rules,
 * metrics, and property tests (the seed is in every property
 * failure; rerun with GREP_SEED=<seed>).
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { handleGrepTool, registerGrepTools } from '../tools/grep.js';
import { handleFileTool } from '../tools/files.js';
import { registry } from '../observability/metrics.js';
import { ZoektGrep, estimateTokens, type GrepQuery } from '../zoekt/index.js';
import type { ServerContext } from '../server.js';
import { ZOEKT_SKIP_REASON, git, indexRepo, makeRepo, rng, startZoekt, tmpDir, type ZoektServer } from './_zoekt.js';

const skip = ZOEKT_SKIP_REASON;
type Result = { content: Array<{ text: string }>; isError?: boolean };
const text = (r: Result): string => r.content[0].text;
const MIB = 1024 * 1024;

function ctx(directoryPath: string | null = null): ServerContext {
  return {
    projectName: 'grep', directoryPath, indexReady: false, startedAt: 0,
    indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
  };
}
const call = async (args: Record<string, unknown>, c: ServerContext = ctx(), signal?: AbortSignal): Promise<Result> => {
  const r = await handleGrepTool('grep_code', args, c, signal);
  assert.ok(r, 'grep_code not served');
  return r as Result;
};
const ok = async (args: Record<string, unknown>, c?: ServerContext): Promise<string> => {
  const r = await call(args, c);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
};
/** An answer without its permalink rows (the links have their own tests). */
const noLinks = (out: string): string => out.split('\n').filter((l) => !/^https:\/\/github\.com\//.test(l)).join('\n');
const fails = async (args: Record<string, unknown>, re: RegExp, c?: ServerContext): Promise<string> => {
  const r = await call(args, c);
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), re);
  return text(r);
};

type Entry = { repo: string; path: string; count: number; link?: string; lines: Array<{ line: number; match: boolean; text: string }> };
interface Parsed {
  matches: number; files: number; repos: number; shown: number; truncated: boolean;
  entries: Entry[];
}
const num = (s: string): number => Number(s.replace(/,/g, ''));
/** The file headings and numbered lines after the header. */
function entriesOf(rows: string[]): Entry[] {
  const entries: Entry[] = [];
  for (const row of rows) {
    const h = /^### ([^/]+)\/(.*) \(([\d,]+) match(?:es)?\)$/.exec(row);
    if (h) { entries.push({ repo: h[1], path: h[2], count: num(h[3]), lines: [] }); continue; }
    if (/^https:\/\/github\.com\//.test(row)) { entries[entries.length - 1].link = row; continue; }
    if (row.startsWith('@ ')) continue; // symbol line (checked in the links and symbols tests)
    const l = /^(\d+)([:-]) (.*)$/.exec(row);
    if (l) { entries[entries.length - 1].lines.push({ line: Number(l[1]), match: l[2] === ':', text: l[3] }); continue; }
    assert.ok(row === '' || row.startsWith('Note: '), `unexpected row: ${JSON.stringify(row)}`);
  }
  return entries;
}
/** grep_code's Markdown back to numbers, files and lines (an answer below the match cap). */
function parse(out: string): Parsed {
  const rows = out.split('\n');
  const head = /^Found ([\d,]+) match(?:es)? in ([\d,]+) files? across ([\d,]+) repos? for .*?(?: \(showing ([\d,]+) files?(?:, counts only)?\))?$/.exec(rows[0]);
  assert.ok(head, `header: ${rows[0]}`);
  assert.match(rows[1], /^truncated: (no|yes, .+)$/);
  const p: Parsed = { matches: num(head[1]), files: num(head[2]), repos: num(head[3]), shown: head[4] ? num(head[4]) : 0, truncated: rows[1] !== 'truncated: no', entries: entriesOf(rows.slice(2)) };
  assert.equal(p.entries.length, p.shown, 'files shown');
  return p;
}
/** The truncated line of every answer above a match cap of `cap`. */
const cappedLine = (cap: string) => `truncated: yes, match cap reached: counting stopped at ${cap} matches, so the totals are not known. The files below are a sample of matching files, which can differ between calls; their lines are true matches. Narrow the search with repos, paths or languages, or a more specific pattern, for exact totals`;
/** An answer above the match cap: its header (every row before the first blank one) and the sample of files. */
function parseCapped(out: string): { header: string; entries: Entry[] } {
  const rows = out.split('\n');
  const blank = rows.indexOf('');
  const header = rows.slice(0, blank < 0 ? rows.length : blank);
  assert.match(header[0], /^Found more than [\d,]+ matches for .+$/);
  assert.match(header[1], /^truncated: yes, match cap reached: /);
  return { header: header.join('\n'), entries: entriesOf(blank < 0 ? [] : rows.slice(blank)) };
}
const grep = async (args: Record<string, unknown>, c?: ServerContext): Promise<Parsed> => parse(await ok(args, c));
/** "repo/path:count" of every file, for a whole answer (maxResults 500). */
const where = (p: Parsed): string[] => p.entries.map((e) => `${e.repo}/${e.path}:${e.count}`).sort();
const linesOf = (p: Parsed, path: string): number[] => p.entries.find((e) => e.path === path)?.lines.filter((l) => l.match).map((l) => l.line) ?? [];

const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_GREP_CONCURRENCY', 'CODE_SEARCH_GREP_TIMEOUT_MS', 'CODE_SEARCH_GREP_MAX_MATCHES', 'CODE_SEARCH_GREP_MAX_REPLY_BYTES'];
const stash: Record<string, string | undefined> = {};
before(() => { for (const k of ENV_KEYS) stash[k] = process.env[k]; });
after(() => {
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
});

/** Repos under a temp root, indexed (except `unindexed`), a zoekt-webserver on them, and the env pointing grep_code at it. */
async function fixture(build: (root: string) => { indexed: string[]; unindexed?: string[] }): Promise<{ root: string; server: ZoektServer; cleanup(): Promise<void> }> {
  const root = tmpDir('grep-repos-');
  const indexDir = tmpDir('grep-index-');
  const { indexed } = build(root);
  for (const folder of indexed) indexRepo(indexDir, join(root, folder));
  const server = await startZoekt(indexDir, indexed.length);
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  process.env.CODE_SEARCH_ZOEKT_ADDR = server.addr;
  process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = indexDir;
  return {
    root, server,
    async cleanup() {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(indexDir, { recursive: true, force: true });
    },
  };
}

const LONG_LINE = 'q' + '0123456789'.repeat(150); // 1,501 characters
const EDGE = [
  '-v flag and --help',                                  // 1
  'say "hi" to \'you\'',                                 // 2
  'path a\\b and \\(x',                                  // 3
  'price $HOME $5',                                      // 4
  'run `cmd` now',                                       // 5
  'call foo(bar) and foo[0] and a.b*c+d?',               // 6
  'first half',                                          // 7
  'second half',                                         // 8
  'café Ünïcode 日本語',                                  // 9
  LONG_LINE,                                             // 10
  'BEGIN block',                                         // 11
  'middle',                                              // 12
  'END block',                                           // 13
].join('\n') + '\n';

/** Random corpus for the property tests: a few repos of small text files, from the seed. */
const SEED = Number(process.env.GREP_SEED ?? Math.floor(Math.random() * 2 ** 31));
const WORDS = ['alpha', 'Alpha', 'ALPHA', 'beta', 'gamma', 'needle', 'Needle', 'foo(bar)', 'a.b', '$x', 'café', 'Café', '日本', 'x_y', '--flag', '"q"', 'a\\b', 'tab\there', 'zz', 'zzz'];
function randomFiles(r: () => number): Record<string, string> {
  const files: Record<string, string> = {};
  const dirs = ['', 'src/', 'src/lib/', 'docs/', 'test/'];
  const exts = ['.ts', '.go', '.py', '.md', '.txt'];
  const n = 3 + Math.floor(r() * 8);
  for (let i = 0; i < n; i++) {
    const lines = Array.from({ length: 1 + Math.floor(r() * 30) }, () =>
      Array.from({ length: Math.floor(r() * 8) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' '));
    files[`${dirs[Math.floor(r() * dirs.length)]}f${i}${exts[Math.floor(r() * exts.length)]}`] = lines.join('\n') + '\n';
  }
  return files;
}

describe('grep_code on a real zoekt-webserver', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;

  before(async () => {
    fx = await fixture((root) => {
      makeRepo(root, 'alpha', {
        'src/edge.txt': EDGE,
        'src/app.ts': 'export const needle = 1;\n',
        'src/main.go': 'package main // needle\n',
        'lib/util.py': 'needle = True\n',
        'README.md': '# needle\n',
        'case.txt': 'Hello\nhello\nHELLO\n',
        'fold.txt': 'İstanbul city\nistanbul lower\nſtop long s\nstop plain\n',
        'crlf.txt': 'needle one\r\nneedle two\r\n',
        'bom.go': '﻿package needle\n',
        'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...Buffer.from('needle\n')]),
        'noeol.txt': 'last needle',
        'empty.txt': '',
        'lfs.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n',
        'binary.bin': Buffer.from('needle\0needle\n'),
        'not-indexed-text.md': 'NOT-INDEXED: contains binary content\n',
        'big.txt': 'needle\n' + 'a'.repeat(2 * MIB),
        'two-mib-line.txt': ('needle ' + 'ab '.repeat(Math.ceil(2 * MIB / 3))).slice(0, 2 * MIB),
        'dir with space/file #1 %20 é.ts': 'spaced needle\n',
        'weird/[a]*?.ts': 'globby needle\n',
        'weird/ab.ts': 'plain needle\n',
        'quote\'s/"dir"/q.md': 'quoted needle\n',
        'every.txt': Array.from({ length: 3000 }, (_, i) => `row ${i + 1} with some text`).join('\n') + '\n',
        'hits.txt': 'hit\n'.repeat(110_000),
        'long.txt': `${'x'.repeat(400)} needle ${'y'.repeat(400)}\n`,
        'ctx.txt': Array.from({ length: 20 }, (_, i) => ([5, 6, 15].includes(i + 1) ? `CTX ${i + 1}` : `line ${i + 1}`)).join('\n') + '\n',
      }, { origin: 'https://github.com/acme/alpha.git' });
      const alpha = join(root, 'alpha');
      writeFileSync(join(root, 'outside-secret.txt'), 'topsecret\n');
      symlinkSync('../outside-secret.txt', join(alpha, 'link-out'));
      symlinkSync('loop-b', join(alpha, 'loop-a'));
      symlinkSync('loop-a', join(alpha, 'loop-b'));
      mkdirSync(join(alpha, 'vendor', 'sub'), { recursive: true }); // a submodule's empty directory: nothing to index
      git(alpha, 'add', '-A');
      git(alpha, 'commit', '-q', '-m', 'links');
      makeRepo(root, 'beta', { 'x.py': 'needle = 1\n', 'y.go': 'package y // needle\n' }, { origin: 'git@github.com:acme/beta.git' });
      makeRepo(root, 'orders', { 'f.txt': 'acme orders needle\n' }, { origin: 'https://github.com/acme/orders.git' });
      makeRepo(root, 'globex__orders', { 'f.txt': 'globex orders needle\n' }, { origin: 'git@github.com:globex/orders.git' });
      makeRepo(root, 'wide', Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`w/${String(i).padStart(3, '0')}.txt`, `widehit ${i}\n`.repeat(1 + (i % 3))])), { origin: 'https://github.com/acme/wide.git' });
      mkdirSync(join(root, 'empty'));
      git(join(root, 'empty'), 'init', '-q', '-b', 'main');
      makeRepo(root, 'notindexed', { 'n.txt': 'needle\n' }, { origin: 'https://github.com/acme/notindexed.git' });
      const r = rng(SEED);
      for (let i = 0; i < 3; i++) makeRepo(root, `prop${i}`, randomFiles(r), { origin: `https://github.com/acme/prop${i}.git` });
      return { indexed: ['alpha', 'beta', 'orders', 'globex__orders', 'wide', 'empty', 'prop0', 'prop1', 'prop2'] };
    });
  });
  after(async () => { await fx?.cleanup(); });

  describe('flag and settings', () => {
    it('off: not listed, not served; on: listed after the file tools\' group', async () => {
      try {
        for (const v of [undefined, '0', 'true']) {
          if (v === undefined) delete process.env.CODE_SEARCH_FILE_TOOLS;
          else process.env.CODE_SEARCH_FILE_TOOLS = v;
          assert.deepEqual(registerGrepTools(), [], String(v));
          assert.equal(await handleGrepTool('grep_code', { pattern: 'needle' }, ctx()), null, String(v));
        }
      } finally {
        process.env.CODE_SEARCH_FILE_TOOLS = '1';
      }
      assert.deepEqual(registerGrepTools().map((t) => t.name), ['grep_code']);
      assert.equal(await handleGrepTool('read_file', { repo: 'alpha', path: 'x' }, ctx()), null);
    });

    it('the description states this server\'s match cap (CODE_SEARCH_GREP_MAX_MATCHES)', () => {
      const description = () => registerGrepTools()[0].description;
      assert.match(description(), /Totals are exact up to the match cap \(1,000,000 matches\)\. Above it counting stops: the answer says "more than 1,000,000 matches" without totals/);
      assert.match(description(), / Below the cap but above 100,000 matches, the files listed are the first by repo name, then path, not the most relevant files\. /);
      try {
        process.env.CODE_SEARCH_GREP_MAX_MATCHES = '250000';
        assert.match(description(), /Totals are exact up to the match cap \(250,000 matches\)\. Above it counting stops: the answer says "more than 250,000 matches" without totals/);
        assert.doesNotMatch(description(), /1,000,000/);
      } finally {
        delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
      }
    });

    it('CODE_SEARCH_ZOEKT_INDEX_DIR unset: a clear "not available" error', async () => {
      const dir = process.env.CODE_SEARCH_ZOEKT_INDEX_DIR;
      delete process.env.CODE_SEARCH_ZOEKT_INDEX_DIR;
      try {
        await fails({ pattern: 'needle' }, /^grep_code: not available on this server: no grep index is configured \(CODE_SEARCH_ZOEKT_INDEX_DIR is not set\)/);
      } finally {
        process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = dir;
      }
    });

    it('clone root unknown: repo names cannot be resolved ("sources not available yet"); an unscoped search still runs', async () => {
      delete process.env.CODE_SEARCH_SOURCES_DIR;
      try {
        await fails({ pattern: 'needle', repos: 'alpha' }, /^grep_code: sources not available yet/);
        assert.ok((await grep({ pattern: 'needle' })).matches > 0);
        assert.equal((await grep({ pattern: 'needle', repos: 'beta' }, ctx(fx.root))).matches, 2, 'ctx.directoryPath is the fallback');
      } finally {
        process.env.CODE_SEARCH_SOURCES_DIR = fx.root;
      }
    });

    it('ref: needs repos; without a ref cache only the default branch is served (ref-tools.test.ts has the rest)', async () => {
      await fails({ pattern: 'needle', ref: 'main' }, /^grep_code: "ref" needs "repos": a branch, tag or commit is looked up per repo\.$/);
      await fails({ pattern: 'needle', repos: 'alpha', ref: 'v1' }, /^grep_code: "v1" is not the default branch of alpha \(main\), and this server serves only the default branch \(no ref cache configured\)\.$/);
      assert.match(await ok({ pattern: 'needle', repos: 'alpha', ref: 'main' }), /\nNote: ref "main" is the default branch of alpha: served at the indexed commit [0-9a-f]{40}\.\n/);
    });

    it('validates every argument against its schema', async () => {
      await fails({}, /Missing required argument "pattern"/);
      await fails({ pattern: 1 }, /"pattern" must be a string/);
      await fails({ pattern: 'x', regex: 'yes' }, /"regex" must be a boolean/);
      await fails({ pattern: 'x', mode: 'count' }, /"mode" must be one of: lines, files/);
      await fails({ pattern: 'x', contextLines: 6 }, /"contextLines" must be at most 5/);
      await fails({ pattern: 'x', contextLines: -1 }, /"contextLines" must be at least 0/);
      await fails({ pattern: 'x', maxResults: 0 }, /"maxResults" must be at least 1/);
      await fails({ pattern: 'x', maxResults: 501 }, /"maxResults" must be at most 500/);
      await fails({ pattern: 'x', maxTokens: 999 }, /"maxTokens" must be at least 1000/);
      await fails({ pattern: 'x', maxTokens: 50_001 }, /"maxTokens" must be at most 50000/);
      await fails({ pattern: 'x', repos: [] }, /"repos" must be/);
      await fails({ pattern: 'x', repos: ',' }, /"repos" must name at least one repo/);
      await fails({ pattern: 'x', languages: ' , ' }, /"languages" must name at least one language/);
      await fails({ pattern: 'x', languages: [null] }, /"languages" must be/);
      await fails({ pattern: 'x', paths: [7] }, /"paths" must be/);
      await fails({ pattern: 'x', ref: 3 }, /"ref" must be a string/);
      await fails({ pattern: 'x', ref: '' }, /"ref" must not be empty/);
    });
  });

  describe('patterns', () => {
    const edge = async (pattern: string, regex = false) => linesOf(await grep({ pattern, regex, repos: 'alpha', paths: 'src/edge.txt' }), 'src/edge.txt');

    it('an empty pattern is an error; whitespace is searched as given', async () => {
      await fails({ pattern: '' }, /^grep_code: "pattern" must not be empty\.$/);
      assert.deepEqual(await edge(' and '), [1, 3, 6]);
    });

    it('a literal is text: leading -, quotes, backslashes, $, backticks, regex metacharacters', async () => {
      assert.deepEqual(await edge('-v'), [1]);
      assert.deepEqual(await edge('--help'), [1]);
      assert.deepEqual(await edge('say "hi"'), [2]);
      assert.deepEqual(await edge("'you'"), [2]);
      assert.deepEqual(await edge('a\\b'), [3]);
      assert.deepEqual(await edge('\\(x'), [3]);
      assert.deepEqual(await edge('$HOME'), [4]);
      assert.deepEqual(await edge('`cmd`'), [5]);
      assert.deepEqual(await edge('foo(bar)'), [6]);
      assert.deepEqual(await edge('a.b*c+d?'), [6]);
      assert.deepEqual(await edge('a.b'), [6]);
      assert.deepEqual(await edge('(?i)hello'), []);
    });

    it('a literal with a newline is one match over both lines', async () => {
      const p = await grep({ pattern: 'first half\nsecond half', repos: 'alpha' });
      assert.deepEqual([p.matches, p.files], [1, 1]);
      assert.deepEqual(p.entries[0].lines.map((l) => l.line), [7, 8]);
      assert.match(await ok({ pattern: 'first half\nsecond half', repos: 'alpha' }), /^Found 1 match in 1 file across 1 repo for "first half\\nsecond half" \(showing 1 file\)$/m);
    });

    it('an invalid regex returns the parser\'s message; a valid one Zoekt\'s query parser would break runs', async () => {
      await fails({ pattern: 'foo(', regex: true }, /^grep_code: invalid regex: error parsing regexp: missing closing \): `foo\(`$/);
      await fails({ pattern: '(?:)', regex: true }, /^grep_code: The regex is valid but Zoekt reduces it to "every file"/);
      assert.deepEqual(await edge('BEGIN[\\s\\S]{0,900}END', true), [11, 12, 13]);
      assert.deepEqual(await edge('foo\\(\\w+\\)', true), [6]);
    });

    it('(?i) inside a regex holds even with caseSensitive true; caseSensitive otherwise', async () => {
      const lines = async (args: Record<string, unknown>) => linesOf(await grep({ repos: 'alpha', paths: 'case.txt', ...args }), 'case.txt');
      assert.deepEqual(await lines({ pattern: 'hello' }), [1, 2, 3]);
      assert.deepEqual(await lines({ pattern: 'hello', caseSensitive: true }), [2]);
      assert.deepEqual(await lines({ pattern: '(?i)hello', regex: true, caseSensitive: true }), [1, 2, 3]);
    });

    it('non-ASCII text, and Zoekt\'s case folding of Turkish dotted I and long s (pinned; differs from unicode.ToLower)', async () => {
      assert.deepEqual(await edge('CAFÉ'), [9]);
      assert.deepEqual(await edge('日本語'), [9]);
      const fold = async (pattern: string) => linesOf(await grep({ pattern, repos: 'alpha', paths: 'fold.txt' }), 'fold.txt');
      assert.deepEqual(await fold('istanbul'), [2], 'unicode.ToLower: [1, 2]');
      assert.deepEqual(await fold('İstanbul'), [1], 'ToLower: [1, 2]');
      assert.deepEqual(await fold('ſtop'), [3]);
      assert.deepEqual(await fold('stop'), [4]);
    });

    it('a pattern over 1,000 characters is searched whole and echoed cut', async () => {
      const out = await ok({ pattern: LONG_LINE.slice(1), repos: 'alpha' });
      assert.match(out, /^Found 1 match in 1 file across 1 repo for "0123456789.{190}"… \(1,500 characters\) \(showing 1 file\)$/m);
      assert.equal(parse(out).entries[0].lines[0].line, 10);
    });

    it('a pattern matching almost every line: exact totals, output cut at maxTokens and marked', async () => {
      const out = await ok({ pattern: 'with some', repos: 'alpha', paths: 'every.txt' });
      const p = parse(out);
      assert.deepEqual([p.matches, p.files], [3000, 1]);
      assert.equal(p.truncated, true);
      assert.ok(estimateTokens(out) <= 10_000, `${estimateTokens(out)} tokens`);
      assert.match(out.split('\n')[1], /^truncated: yes, [\d,]+ more lines of the last file shown not shown \(maxTokens 10,000; raise it \(up to 50,000\) or narrow/);
    });
  });

  describe('file content', () => {
    it('binary and over-size files are not searched; empty, no newline, CRLF, BOM, invalid UTF-8, LFS pointer are', async () => {
      const p = await grep({ pattern: 'needle', repos: 'alpha', maxResults: 500, maxTokens: 50_000 });
      const paths = p.entries.map((e) => e.path);
      for (const skipped of ['binary.bin', 'big.txt']) assert.ok(!paths.includes(skipped), skipped);
      for (const kept of ['noeol.txt', 'crlf.txt', 'bom.go', 'latin1.txt', 'two-mib-line.txt']) assert.ok(paths.includes(kept), kept);
      const lines = (path: string) => p.entries.find((e) => e.path === path)!.lines.map((l) => l.text);
      assert.deepEqual(lines('crlf.txt'), ['needle one', 'needle two'], 'no \\r in the text');
      assert.deepEqual(lines('bom.go'), ['﻿package needle'], 'the BOM is content');
      assert.deepEqual(lines('latin1.txt'), ['caf� needle']);
      assert.deepEqual(lines('noeol.txt'), ['last needle']);
      assert.ok((await grep({ pattern: 'git-lfs.github.com/spec', repos: 'alpha' })).entries.some((e) => e.path === 'lfs.bin'));
      assert.deepEqual(linesOf(await grep({ pattern: 'one$', regex: true, repos: 'alpha', paths: 'crlf.txt' }), 'crlf.txt'), [], '$ is before \\n, after \\r');
      assert.deepEqual(linesOf(await grep({ pattern: '^package', regex: true, repos: 'alpha', paths: 'bom.go' }), 'bom.go'), [], 'the BOM comes first');
    });

    it('a zero-width match in an empty file or at the end of a file is listed with its (empty) line', async () => {
      const p = await grep({ pattern: '\\z', regex: true, repos: 'alpha', paths: ['empty.txt', 'case.txt'] });
      assert.deepEqual(where(p), ['alpha/case.txt:1', 'alpha/empty.txt:1']);
      for (const e of p.entries) assert.deepEqual(e.lines.map((l) => [l.match, l.text]), [[true, '']]);
      assert.match(await ok({ pattern: '\\z', regex: true, repos: 'alpha', paths: 'empty.txt' }), /\n### alpha\/empty\.txt \(1 match\)\nhttps:\/\/github\.com\/acme\/alpha\/blob\/[0-9a-f]{40}\/empty\.txt#L1\n1: $/);
    });

    it('a line over 300 characters is cut, also in a single 2 MiB line', async () => {
      const long = (await grep({ pattern: 'needle', repos: 'alpha', paths: 'long.txt' })).entries[0].lines[0].text;
      assert.equal(long, `${'x'.repeat(300)} […]`);
      const two = (await grep({ pattern: 'needle', repos: 'alpha', paths: 'two-mib-line.txt' })).entries[0].lines[0].text;
      assert.equal([...two].length, 300 + 4);
    });

    it('files skipped at index time are dropped: their "NOT-INDEXED: <reason>" placeholders never match, a real file with that text does', async () => {
      for (const pattern of ['NOT-INDEXED', 'contains binary content', 'NOT-INDEXED: exceeds the maximum size limit']) {
        assert.deepEqual(where(await grep({ pattern, repos: 'alpha', maxResults: 500 })), pattern.includes('exceeds') ? [] : ['alpha/not-indexed-text.md:1'], pattern);
      }
      assert.deepEqual(where(await grep({ pattern: '^NOT-INDEXED: ', regex: true, maxResults: 500 })), ['alpha/not-indexed-text.md:1']);
    });

    it('the match cap (CODE_SEARCH_GREP_MAX_MATCHES): exact at it and one below, "more than <cap>" one above; 110,000 matches in one file', async () => {
      const args = { pattern: 'hit', repos: 'alpha', paths: 'hits.txt', mode: 'files' };
      try {
        for (const cap of ['110000', '110001', undefined]) { // at the cap, one below it; the default, 1,000,000
          if (cap === undefined) delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
          else process.env.CODE_SEARCH_GREP_MAX_MATCHES = cap;
          const p = await grep(args);
          assert.deepEqual([p.matches, p.files, p.entries[0].count, p.truncated], [110_000, 1, 110_000, false], cap);
        }
        process.env.CODE_SEARCH_GREP_MAX_MATCHES = '109999'; // one above it
        assert.equal(noLinks(await ok(args)), ['Found more than 109,999 matches for "hit"', cappedLine('109,999'), '', '### alpha/hits.txt (110,000 matches)'].join('\n'));
      } finally {
        delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
      }
    });

    it('an answer over the reply limit (CODE_SEARCH_GREP_MAX_REPLY_BYTES): fewer files with exact totals; refused, "narrow the search", when one match alone is over it; the next grep is served', async () => {
      const whole = { pattern: '(?s)\\A.+', regex: true, repos: 'alpha' }; // every file whole: 2 MiB of two-mib-line.txt alone
      // The default, 128 MiB: the whole files of this fixture fit.
      const truth = await grep({ ...whole, mode: 'files', maxResults: 500 });
      assert.ok(truth.files > 20 && truth.matches === truth.files && !truth.truncated, `${truth.matches} matches in ${truth.files} files`);
      try {
        process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES = '1000000';
        await fails({ ...whole, paths: 'two-mib-line.txt' }, /^grep_code: Matches too large to return: Zoekt's answer is [\d.]+ MB, over the 1 MB reply limit\. Narrow the search with repos, paths or languages, or a more specific pattern\.$/);
        const p = await grep({ ...whole, mode: 'files', maxResults: 500 });
        assert.deepEqual([p.matches, p.files, p.repos], [truth.matches, truth.files, truth.repos]);
        assert.ok(p.shown < p.files && p.truncated, `${p.shown} of ${p.files} files shown`);
        assert.equal((await grep({ pattern: 'needle', repos: 'beta' })).matches, 2, 'a small answer under the same limit');
      } finally {
        delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES;
      }
    });
  });

  describe('paths', () => {
    const files = async (paths: unknown, pattern = 'needle') => (await grep({ pattern, repos: 'alpha', paths, maxResults: 500 })).entries.map((e) => e.path).sort();

    it('a directory with or without a trailing slash means everything under it; ./ and / are the root', async () => {
      assert.deepEqual(await files('src/'), ['src/app.ts', 'src/main.go']);
      assert.deepEqual(await files('src'), ['src/app.ts', 'src/main.go']);
      assert.deepEqual(await files('/src/'), ['src/app.ts', 'src/main.go'], 'a leading / is the repo root, not an absolute path');
      assert.equal((await files('./')).length, (await files('/')).length);
    });

    it('globs: * stays in a directory, ** crosses them, {a,b}; a string is one glob, commas and all', async () => {
      assert.deepEqual(await files('*.md'), ['README.md']);
      assert.deepEqual(await files('**/*.md'), ['README.md', 'quote\'s/"dir"/q.md']);
      assert.deepEqual(await files('{src,lib}/*.{ts,py}'), ['lib/util.py', 'src/app.ts']);
      assert.deepEqual(await files(['src/*.go', 'lib/']), ['lib/util.py', 'src/main.go']);
    });

    it('spaces, #, %, non-ASCII, quotes and glob characters in real names (escaped with \\)', async () => {
      assert.deepEqual(await files('dir with space/'), ['dir with space/file #1 %20 é.ts']);
      assert.deepEqual(await files('**/file #1 %20 é.ts'), ['dir with space/file #1 %20 é.ts']);
      assert.deepEqual(await files('quote\'s/"dir"/'), ['quote\'s/"dir"/q.md']);
      assert.deepEqual(await files('weird/\\[a\\]\\*\\?.ts'), ['weird/[a]*?.ts']);
      assert.deepEqual(await files('weird/[a]*?.ts'), ['weird/ab.ts'], 'unescaped, it is a glob');
    });

    it('.. and a path filter matching nothing give no match, not an error', async () => {
      const none = await grep({ pattern: 'needle', repos: 'alpha', paths: '../beta/' });
      assert.deepEqual([none.matches, none.files, none.truncated], [0, 0, false]);
      assert.match(await ok({ pattern: 'needle', paths: 'no/such/dir/' }), /^Found 0 matches in 0 files across 0 repos for "needle"\ntruncated: no$/);
    });

    it('symlinks are their target text, never followed (outside the repo, or a loop); a submodule directory has nothing', async () => {
      assert.equal((await grep({ pattern: 'topsecret' })).matches, 0, 'the file outside the repo is not reachable');
      const out = await grep({ pattern: 'outside-secret', repos: 'alpha' });
      assert.deepEqual(where(out), ['alpha/link-out:1']);
      assert.deepEqual(out.entries[0].lines.map((l) => l.text), ['../outside-secret.txt']);
      assert.deepEqual(where(await grep({ pattern: 'loop-', repos: 'alpha' })), ['alpha/loop-a:1', 'alpha/loop-b:1']);
      assert.equal((await grep({ pattern: 'needle', repos: 'alpha', paths: 'vendor/' })).files, 0);
    });
  });

  describe('repos', () => {
    it('name, org/name and github.com/org/name, in any case, are the same repo', async () => {
      const want = await ok({ pattern: 'needle', repos: 'beta' });
      for (const repos of ['BETA', 'acme/beta', 'ACME/BETA', 'github.com/acme/beta', 'https://github.com/acme/beta.git', ['beta', 'acme/beta']]) {
        assert.equal(await ok({ pattern: 'needle', repos }), want, JSON.stringify(repos));
      }
    });

    it('a bare name held by two orgs searches both; org/name or the folder picks one', async () => {
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: 'orders' })), ['globex__orders/f.txt:1', 'orders/f.txt:1']);
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: 'globex/orders' })), ['globex__orders/f.txt:1']);
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: 'Globex__Orders' })), ['globex__orders/f.txt:1']);
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: 'acme/orders' })), ['orders/f.txt:1']);
    });

    it('array, one name or a comma-separated list; commas separate names in an array entry too', async () => {
      const a = await ok({ pattern: 'needle', repos: ['alpha', 'beta'] });
      for (const repos of ['alpha, beta', ['alpha, beta'], ['alpha,', 'beta']]) assert.equal(await ok({ pattern: 'needle', repos }), a, JSON.stringify(repos));
      assert.equal(parse(a).repos, 2);
      await fails({ pattern: 'needle', repos: [','] }, /"repos" must name at least one repo/);
    });

    it('a clone with no origin URL and no <org>__ prefix answers its bare name only; any org/name for it is unknown', async () => {
      assert.equal((await grep({ pattern: 'needle', repos: 'empty' })).files, 0);
      for (const repos of ['EVIL/empty', 'acme/empty', 'github.com/EVIL/empty']) {
        await fails({ pattern: 'needle', repos }, /^grep_code: Unknown repo "[^"]+": empty is indexed as github\.com\/\?\/empty \(folder empty\)\.$/);
      }
    });

    it('a clone folder that is a symlink to a directory outside the clone root is refused; one inside it is not', async () => {
      const outside = tmpDir('grep-outside-');
      makeRepo(outside, 'other', { 'o.txt': 'OTHERREPO-SECRET needle\n' });
      symlinkSync(join(outside, 'other'), join(fx.root, 'linkedrepo'));
      symlinkSync(join(fx.root, 'beta'), join(fx.root, 'betalink'));
      try {
        await fails({ pattern: 'needle', repos: 'linkedrepo' }, /^grep_code: Repo folder linkedrepo does not resolve to a directory inside the clone root: refused\.$/);
        await fails({ pattern: 'needle', repos: ['beta', 'linkedrepo'] }, /refused/);
        // Inside the root it resolves; not indexed under that folder name, so the grep index says so.
        await fails({ pattern: 'needle', repos: 'betalink' }, /^grep_code: Not in the grep index yet: betalink\./);
      } finally {
        rmSync(join(fx.root, 'linkedrepo'));
        rmSync(join(fx.root, 'betalink'));
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('unknown: an error listing close matches; a repo with no index yet says so; an empty repo has no match', async () => {
      await fails({ pattern: 'needle', repos: 'alpah' }, /^grep_code: Unknown repo "alpah"\. Close matches: alpha/);
      await fails({ pattern: 'needle', repos: ['initech/beta'] }, /^grep_code: Unknown repo "initech\/beta": beta is indexed as github\.com\/acme\/beta \(folder beta\)\.$/);
      // Beside a known one: the known one is searched, the unknown one noted.
      assert.match(await ok({ pattern: 'needle', repos: ['beta', 'initech/beta'] }), /^Found 2 matches in 2 files across 1 repo for "needle" \(showing 2 files\)\ntruncated: no\nNote: Unknown repo "initech\/beta": beta is indexed as github\.com\/acme\/beta \(folder beta\)\. Not searched; the answer covers the other named repos\.\n/);
      await fails({ pattern: 'needle', repos: 'notindexed' }, /^grep_code: Not in the grep index yet: notindexed\. A repo can be searched once the grep index has caught up/);
      const empty = await grep({ pattern: 'needle', repos: 'empty' });
      assert.deepEqual([empty.matches, empty.files, empty.truncated], [0, 0, false]);
    });
  });

  describe('output and limits', () => {
    it('the header: totals, files shown; files by Zoekt score, then repo, then path', async () => {
      const out = await ok({ pattern: 'needle', repos: ['beta', 'orders', 'globex__orders'] });
      assert.equal(noLinks(out), [
        'Found 4 matches in 4 files across 3 repos for "needle" (showing 4 files)',
        'truncated: no',
        '',
        '### beta/x.py (1 match)',
        '1: needle = 1',
        '',
        '### globex__orders/f.txt (1 match)',
        '1: globex orders needle',
        '',
        '### orders/f.txt (1 match)',
        '1: acme orders needle',
        '',
        '### beta/y.go (1 match)',
        '1: package y // needle',
      ].join('\n'));
      const wide = await grep({ pattern: 'widehit', repos: 'wide', maxResults: 5 });
      assert.deepEqual(wide.entries.map((e) => `${e.path}:${e.count}`), ['w/000.txt:1', 'w/003.txt:1', 'w/006.txt:1', 'w/009.txt:1', 'w/012.txt:1']);
    });

    it('maxResults 1 and 500: the files shown change, the totals never', async () => {
      const one = await ok({ pattern: 'widehit', repos: 'wide', maxResults: 1 });
      assert.match(one, /^Found 1,039 matches in 520 files across 1 repo for "widehit" \(showing 1 file\)\ntruncated: yes, 519 more files not shown \(maxResults 1; raise it \(up to 500\) or narrow/);
      const max = await grep({ pattern: 'widehit', repos: 'wide', maxResults: 500, maxTokens: 50_000, mode: 'files' });
      assert.deepEqual([max.matches, max.files, max.shown, max.truncated], [1039, 520, 500, true]);
      const all = await grep({ pattern: 'widehit', repos: 'wide', paths: 'w/0*', maxResults: 500, maxTokens: 50_000 });
      assert.deepEqual([all.files, all.shown, all.truncated], [100, 100, false]);
    });

    it('files mode: counts only, same totals', async () => {
      const out = await ok({ pattern: 'needle', repos: ['beta', 'acme/orders'], mode: 'files' });
      assert.equal(noLinks(out), 'Found 3 matches in 3 files across 2 repos for "needle" (showing 3 files, counts only)\ntruncated: no\n\n### beta/x.py (1 match)\n### orders/f.txt (1 match)\n### beta/y.go (1 match)');
    });

    it('contextLines 0 to 5: lines around each match as "N-", totals unchanged', async () => {
      const at = async (contextLines: number) => (await grep({ pattern: 'CTX', repos: 'alpha', paths: 'ctx.txt', contextLines })).entries[0];
      assert.deepEqual((await at(0)).lines.map((l) => `${l.line}${l.match ? ':' : '-'}`), ['5:', '6:', '15:']);
      assert.deepEqual((await at(1)).lines.map((l) => `${l.line}${l.match ? ':' : '-'}`), ['4-', '5:', '6:', '7-', '14-', '15:', '16-']);
      const five = await at(5);
      assert.deepEqual(five.lines.map((l) => l.line), [...Array.from({ length: 20 }, (_, i) => i + 1)]);
      assert.equal(five.count, 3);
    });

    it('the whole answer stays within maxTokens, and truncated is set exactly when something was left out', async () => {
      for (let maxTokens = 1000; maxTokens <= 1600; maxTokens += 7) {
        const out = await ok({ pattern: 'with some', repos: 'alpha', paths: 'every.txt', maxTokens });
        assert.ok(estimateTokens(out) <= maxTokens, `maxTokens ${maxTokens}: ${estimateTokens(out)} tokens`);
        const p = parse(out);
        const shown = p.entries.reduce((a, e) => a + e.lines.length, 0);
        assert.equal(p.truncated, shown < 3000, `maxTokens ${maxTokens}`);
        // Cut on a line: one more line would not have fitted.
        const next = `${shown + 1}: row ${shown + 1} with some text\n`;
        assert.ok(estimateTokens(out) + estimateTokens(next) > maxTokens - 200, `maxTokens ${maxTokens}: room left for more lines`);
      }
      const all = await grep({ pattern: 'with some', repos: 'alpha', paths: 'every.txt', maxTokens: 50_000 });
      assert.deepEqual([all.truncated, all.entries[0].lines.length], [false, 3000]);
    });
  });

  describe('filters', () => {
    it('languages: case-insensitive names and aliases; one no file has; unknown ones', async () => {
      const go = await ok({ pattern: 'needle', repos: 'alpha', languages: 'Go' });
      for (const languages of ['go', 'GO', 'golang', ['golang']]) assert.equal(await ok({ pattern: 'needle', repos: 'alpha', languages }), go, JSON.stringify(languages));
      assert.deepEqual(where(parse(go)), ['alpha/bom.go:1', 'alpha/src/main.go:1']);
      const goPython = await ok({ pattern: 'needle', repos: 'alpha', languages: 'go,python' });
      assert.deepEqual(where(parse(goPython)), ['alpha/bom.go:1', 'alpha/lib/util.py:1', 'alpha/src/main.go:1']);
      // A comma in an array entry separates names as in the string: nothing after it is dropped.
      for (const languages of [['go,python'], ['go', ' python, '], ['Go, Python']]) assert.equal(await ok({ pattern: 'needle', repos: 'alpha', languages }), goPython, JSON.stringify(languages));
      assert.match(await ok({ pattern: 'needle', repos: 'alpha', languages: ['go,nosuchlang'] }), /\nNote: Unknown language: "nosuchlang".*: ignored; searched Go\.\n/);
      assert.equal((await grep({ pattern: 'needle', repos: 'alpha', languages: 'Haskell' })).files, 0);
      await fails({ pattern: 'needle', languages: 'nosuchlang' }, /^grep_code: Unknown language: "nosuchlang"/);
      await fails({ pattern: 'needle', languages: ['golan'] }, /did you mean "Go"/);
      await fails({ pattern: 'needle', languages: 'constructor' }, /^grep_code: Unknown language: "constructor"/);
      const mixed = await ok({ pattern: 'needle', repos: 'alpha', languages: ['JSX', 'TypeScript'] });
      assert.match(mixed, /\nNote: Unknown language: "JSX" \(did you mean .*\): ignored; searched TypeScript\.\n/);
      assert.deepEqual(where(parse(mixed)), ['alpha/dir with space/file #1 %20 é.ts:1', 'alpha/src/app.ts:1', 'alpha/weird/[a]*?.ts:1', 'alpha/weird/ab.ts:1']);
    });

    it('filters combined with repos narrow each other', async () => {
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: ['alpha', 'beta'], languages: 'Go', paths: 'src/' })), ['alpha/src/main.go:1']);
      assert.deepEqual(where(await grep({ pattern: 'needle', repos: ['alpha', 'beta'], languages: 'Python' })), ['alpha/lib/util.py:1', 'beta/x.py:1']);
    });
  });

  describe('server state and metrics', () => {
    it('Zoekt down: a clear error, kept apart from "no match"; after a restart it answers again', async () => {
      await fx.server.stop();
      try {
        await fails({ pattern: 'needle' }, /^grep_code: the grep index server cannot be reached \(it may be starting or restarting\); retry shortly\./);
      } finally {
        await fx.server.start();
      }
      assert.ok((await grep({ pattern: 'needle', repos: 'beta' })).matches === 2);
      const none = await call({ pattern: 'no-such-text-anywhere-qqq' });
      assert.notEqual(none.isError, true);
      assert.match(text(none), /^Found 0 matches in 0 files across 0 repos/);
    });

    it('records request count, errors and duration under its own label', async () => {
      await ok({ pattern: 'needle', repos: 'beta' });
      await fails({ pattern: 'foo(', regex: true }, /invalid regex/);
      const body = registry.render();
      assert.match(body, /code_search_queries_total\{mode="grep_code",outcome="ok"\} \d+/);
      assert.match(body, /code_search_queries_total\{mode="grep_code",outcome="error"\} \d+/);
      assert.match(body, /code_search_errors_total\{kind="grep_code"\} \d+/);
      assert.match(body, /code_search_query_duration_seconds_count\{mode="grep_code"\} \d+/);
    });
  });

  // -------------------------------------------------------------------------
  // Properties on random input
  // -------------------------------------------------------------------------

  describe(`properties (seed ${SEED}; rerun with GREP_SEED=${SEED})`, () => {
    const r = rng(SEED ^ 0x5bd1e995);
    const fail = (msg: string) => `seed ${SEED}: ${msg}`;
    const REPOS = ['prop0', 'prop1', 'prop2'];
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
    const randomPattern = (): string => (r() < 0.8 ? pick(WORDS).slice(0, 1 + Math.floor(r() * 6)) : pick(['qqq', 'é', ' ', 'a b', 'zz z']));
    const randomFilter = (): Record<string, unknown> => {
      const f: Record<string, unknown> = {};
      if (r() < 0.4) f.paths = pick(['src/', 'docs/', '**/*.ts', '*.go', 'src/lib/', '{test,docs}/']);
      if (r() < 0.3) f.languages = pick(['TypeScript', 'go', 'Python', 'Markdown', 'Text']);
      return f;
    };
    const all = { maxResults: 500, maxTokens: 50_000 };
    const fileCounts = (p: Parsed) => new Map(p.entries.map((e) => [`${e.repo}/${e.path}`, e.count]));
    const fileLines = (p: Parsed) => new Map(p.entries.map((e) => [`${e.repo}/${e.path}`, e.lines.filter((l) => l.match).map((l) => l.line)]));

    it('files and lines modes report the same totals and files; totals never change with maxResults, maxTokens or contextLines', async () => {
      for (let i = 0; i < 40; i++) {
        const q = { pattern: randomPattern(), repos: REPOS, caseSensitive: r() < 0.3, ...randomFilter() };
        const base = await grep({ ...q, ...all });
        const files = await grep({ ...q, ...all, mode: 'files' });
        assert.deepEqual([files.matches, files.files, files.repos], [base.matches, base.files, base.repos], fail(`files mode ${JSON.stringify(q)}`));
        assert.deepEqual(where(files), where(base), fail(`files mode ${JSON.stringify(q)}`));
        const varied = await grep({ ...q, maxResults: 1 + Math.floor(r() * 5), maxTokens: 1000 + Math.floor(r() * 3000), contextLines: Math.floor(r() * 6) });
        assert.deepEqual([varied.matches, varied.files, varied.repos], [base.matches, base.files, base.repos], fail(`limits ${JSON.stringify(q)}`));
      }
    });

    it('searching repos separately and adding equals searching them together', async () => {
      for (let i = 0; i < 25; i++) {
        const q = { pattern: randomPattern(), caseSensitive: r() < 0.3, ...randomFilter(), ...all };
        const together = await grep({ ...q, repos: REPOS });
        const parts = await Promise.all(REPOS.map((repo) => grep({ ...q, repos: repo })));
        assert.equal(parts.reduce((a, p) => a + p.matches, 0), together.matches, fail(JSON.stringify(q)));
        assert.equal(parts.reduce((a, p) => a + p.files, 0), together.files, fail(JSON.stringify(q)));
        assert.deepEqual(parts.flatMap(where).sort(), where(together), fail(JSON.stringify(q)));
      }
    });

    it('case-insensitive returns everything case-sensitive does', async () => {
      for (let i = 0; i < 25; i++) {
        const q = { pattern: randomPattern(), repos: REPOS, ...randomFilter(), ...all };
        const sensitive = fileLines(await grep({ ...q, caseSensitive: true }));
        const insensitive = fileLines(await grep({ ...q, caseSensitive: false }));
        for (const [f, ls] of sensitive) {
          const wider = new Set(insensitive.get(f) ?? []);
          assert.ok(ls.every((l) => wider.has(l)), fail(`${JSON.stringify(q)}: ${f} lines ${ls} not all in ${[...wider]}`));
        }
      }
    });

    it('a literal search equals a regex search for the escaped text', async () => {
      const escape = (s: string) => s.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
      for (let i = 0; i < 25; i++) {
        const q = { repos: REPOS, caseSensitive: r() < 0.5, ...randomFilter(), ...all };
        const pattern = randomPattern();
        const literal = await ok({ ...q, pattern });
        const regex = await ok({ ...q, pattern: escape(pattern), regex: true });
        assert.equal(literal.split('\n').slice(1).join('\n'), regex.split('\n').slice(1).join('\n'), fail(`${JSON.stringify(pattern)} ${JSON.stringify(q)}`));
        assert.deepEqual([parse(literal).matches, parse(literal).files], [parse(regex).matches, parse(regex).files]);
      }
    });

    it('adding a filter never adds results', async () => {
      for (let i = 0; i < 25; i++) {
        const q = { pattern: randomPattern(), repos: REPOS, caseSensitive: r() < 0.3, ...all };
        const wide = fileCounts(await grep(q));
        const narrow = await grep({ ...q, ...randomFilter(), ...(r() < 0.5 ? { repos: pick(REPOS) } : {}) });
        for (const [f, c] of fileCounts(narrow)) assert.equal(c, wide.get(f), fail(`${JSON.stringify(q)}: ${f}`));
        assert.ok(narrow.matches <= [...wide.values()].reduce((a, b) => a + b, 0), fail(JSON.stringify(q)));
      }
    });

    it('every line number, read back with read_file, holds the match', async () => {
      for (let i = 0; i < 25; i++) {
        const pattern = randomPattern();
        const caseSensitive = r() < 0.5;
        if (pattern.includes('\n')) continue;
        const p = await grep({ pattern, repos: REPOS, caseSensitive, ...all });
        for (const e of p.entries.slice(0, 5)) {
          for (const l of e.lines.slice(0, 5)) {
            const read = text((await handleFileTool('read_file', { repo: e.repo, path: e.path, startLine: l.line, endLine: l.line }, ctx())) as Result);
            const lineText = read.slice(read.indexOf('\n\n') + 2).replace(/^\d+\t/, '');
            assert.equal(lineText, l.text, fail(`${e.repo}/${e.path}:${l.line} text`));
            const has = caseSensitive ? lineText.includes(pattern) : lineText.toLowerCase().includes(pattern.toLowerCase());
            assert.ok(has, fail(`${JSON.stringify(pattern)} not in ${e.repo}/${e.path}:${l.line} ${JSON.stringify(lineText)}`));
          }
        }
      }
    });

    it('the same call twice gives the same answer', async () => {
      for (let i = 0; i < 25; i++) {
        const q = { pattern: randomPattern(), repos: r() < 0.5 ? REPOS : pick(REPOS), caseSensitive: r() < 0.3, ...randomFilter(), maxResults: 1 + Math.floor(r() * 20), contextLines: Math.floor(r() * 3) };
        assert.deepEqual(await call(q), await call(q), fail(JSON.stringify(q)));
      }
    });
  });
});

/**
 * Above the match cap: 16 repos (one shard each, more than the
 * search workers of a typical machine) whose every file alone exceeds a test cap of 50,
 * so Zoekt stops part-way and the counts it reaches can vary between calls.
 */
describe(`grep_code above the match cap on a real zoekt-webserver (seed ${SEED}; rerun with GREP_SEED=${SEED})`, { skip }, () => {
  const CAP = 50;
  const FOLDERS = Array.from({ length: 16 }, (_, k) => `cap${String(k).padStart(2, '0')}`);
  let fx: Awaited<ReturnType<typeof fixture>>;
  const r = rng(SEED ^ 0x2f6b3c1d);
  const fail = (msg: string) => `seed ${SEED}: ${msg}`;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  before(async () => {
    fx = await fixture((root) => {
      const words = ['capword', 'Capword', 'cap', 'other', 'filler', 'CAP-x'];
      for (const folder of FOLDERS) {
        // Each file: 40 to 59 lines, each with "capword" and up to 4 random words: at least 40 matches of "cap".
        const file = () => Array.from({ length: 40 + Math.floor(r() * 20) }, () =>
          ['capword', ...Array.from({ length: Math.floor(r() * 5) }, () => pick(words))].join(' ')).join('\n') + '\n';
        makeRepo(root, folder, { 'a.go': file(), 'b.txt': file(), 'docs/c.md': file() }, { origin: `https://github.com/acme/${folder}.git` });
      }
      return { indexed: FOLDERS };
    });
  });
  after(async () => {
    delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    await fx?.cleanup();
  });

  /** Queries whose true total is far above CAP (every file has more than CAP / 2 matches of each). */
  const randomQuery = (): Record<string, unknown> => {
    const q: Record<string, unknown> = r() < 0.75
      ? { pattern: pick(['cap', 'capword', 'CAPWORD', 'apwo']), caseSensitive: false }
      : { pattern: pick(['cap\\w+', 'c.p', '^capword']), regex: true };
    const filter = r();
    if (filter < 0.25) q.paths = pick(['**/*.go', 'docs/', '*.txt']);
    else if (filter < 0.5) q.languages = pick([['Go', 'nosuchlang'], 'Text', ['Markdown']]); // the unknown name's note is part of the header
    if (r() < 0.3) q.repos = FOLDERS.filter(() => r() < 0.5).concat(FOLDERS[0], FOLDERS[1]);
    return q;
  };
  const header = (q: Record<string, unknown>, out: string): string => {
    const h = parseCapped(out).header.split('\n');
    assert.equal(h[0], `Found more than ${CAP} matches for ${JSON.stringify(q.pattern)}`, fail(JSON.stringify(q)));
    assert.equal(h[1], cappedLine(String(CAP)), fail(JSON.stringify(q)));
    return h.join('\n');
  };

  it('the header is "more than <cap>", identical across repeats, modes, maxResults, maxTokens and contextLines; every listed file and line is a true match', async (t) => {
    const queries = Array.from({ length: 20 }, randomQuery);
    // The whole truth of each query, with a cap far above it.
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = '1000000';
    const truth = [];
    for (const q of queries) {
      const p = await grep({ ...q, maxResults: 500, maxTokens: 50_000 });
      assert.ok(p.matches > CAP && p.repos >= 2 && !p.truncated, fail(`not above the cap across shards, or cut: ${JSON.stringify(q)} ${p.matches} matches in ${p.repos} repos`));
      truth.push(new Map(p.entries.map((e) => [`${e.repo}/${e.path}`, e])));
    }
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = String(CAP);
    let filesChecked = 0;
    let linesChecked = 0;
    for (const [i, q] of queries.entries()) {
      const variants = [
        { ...q },
        { ...q },
        { ...q, mode: 'files' },
        { ...q, mode: 'files', maxResults: 1 + Math.floor(r() * 500) },
        { ...q, maxResults: 1 + Math.floor(r() * 5), maxTokens: 1000 + Math.floor(r() * 3000), contextLines: Math.floor(r() * 6) },
        { ...q, maxResults: 500, maxTokens: 50_000, contextLines: Math.floor(r() * 6) },
      ];
      const want = header(q, await ok(variants[0]));
      for (const v of variants) {
        const out = await ok(v);
        assert.equal(header(q, out), want, fail(`header of ${JSON.stringify(v)}`));
        for (const e of parseCapped(out).entries) {
          const at = `${e.repo}/${e.path}`;
          const real = truth[i].get(at);
          assert.ok(real, fail(`${JSON.stringify(v)}: ${at} listed, not a matching file`));
          assert.equal(e.count, real.count, fail(`${JSON.stringify(v)}: ${at} count`));
          filesChecked++;
          const realLines = new Map(real.lines.map((l) => [l.line, l.text]));
          for (const l of e.lines.filter((x) => x.match)) {
            assert.equal(realLines.get(l.line), l.text, fail(`${JSON.stringify(v)}: ${at}:${l.line} is not a true match line`));
            linesChecked++;
          }
        }
      }
    }
    t.diagnostic(`20 queries x 6 calls: ${filesChecked} listed files and ${linesChecked} listed lines checked against the uncapped answers`);
  });

  it('every listed line, read back with read_file, holds the match; the sample is labelled and stays within maxTokens', async () => {
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = String(CAP);
    for (const pattern of ['capword', 'Capword', 'apwo']) {
      const out = await ok({ pattern, caseSensitive: true, maxResults: 500, maxTokens: 50_000 });
      assert.match(out, /The files below are a sample of matching files, which can differ between calls; their lines are true matches\./);
      assert.ok(estimateTokens(out) <= 50_000);
      for (const e of parseCapped(out).entries.slice(0, 4)) {
        for (const l of e.lines.slice(0, 4)) {
          const read = text((await handleFileTool('read_file', { repo: e.repo, path: e.path, startLine: l.line, endLine: l.line }, ctx())) as Result);
          const lineText = read.slice(read.indexOf('\n\n') + 2).replace(/^\d+\t/, '');
          assert.equal(lineText, l.text, fail(`${e.repo}/${e.path}:${l.line}`));
          assert.ok(lineText.includes(pattern), fail(`${pattern} not in ${e.repo}/${e.path}:${l.line}`));
        }
      }
    }
  });

  it('the reply limit never decides an answer above the cap: when the files to show are over it, one file is fetched and the header is the same', async (t) => {
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = String(CAP);
    const queries: Array<Record<string, unknown>> = [{ pattern: 'cap' }, { pattern: 'capword', caseSensitive: true }, { pattern: 'cap\\w+', regex: true }];
    // Zoekt's reply sizes on this fixture, through the engine: the repo list, one file (contextLines 5), every file found.
    const g = new ZoektGrep({ addr: fx.server.addr, maxMatches: CAP });
    const sizes: number[] = [];
    const client = g.client as unknown as Record<'search' | 'list', (...a: unknown[]) => Promise<Buffer>>;
    for (const m of ['search', 'list'] as const) {
      const f = client[m].bind(g.client);
      client[m] = async (...a) => { const b = await f(...a); sizes.push(b.length); return b; };
    }
    let oneFile = 0;
    let allFiles = Infinity;
    try {
      for (const q of queries) {
        for (let i = 0; i < 3; i++) {
          sizes.length = 0;
          const res = await g.search({ ...q, contextLines: 5 } as GrepQuery, { maxFiles: 1 });
          assert.ok(res.capped);
          oneFile = Math.max(oneFile, ...sizes);
          sizes.length = 0;
          await g.search(q as unknown as GrepQuery, { maxFiles: 500 });
          allFiles = Math.min(allFiles, ...sizes);
        }
      }
    } finally {
      g.close();
    }
    const limit = 2 * oneFile;
    assert.ok(limit < allFiles, `fixture: a limit of ${limit} bytes (2 x the largest one-file reply or repo list) must be under every reply of all files found (${allFiles})`);
    const defaults = new Map<Record<string, unknown>, string>();
    for (const q of queries) defaults.set(q, header(q, await ok(q)));
    let calls = 0;
    try {
      process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES = String(limit);
      for (const q of queries) {
        for (const mode of ['lines', 'files']) for (const contextLines of [0, 5]) for (const maxResults of [1, 500]) for (let i = 0; i < 2; i++) {
          const v = { ...q, mode, contextLines, maxResults, maxTokens: 50_000 };
          const out = await ok(v);
          assert.equal(header(q, out), defaults.get(q), fail(`header of ${JSON.stringify(v)} under a ${limit}-byte reply limit`));
          const { entries } = parseCapped(out);
          // 500 files to show are over the limit: the sample is the one file fetched instead.
          assert.equal(entries.length, 1, fail(`${JSON.stringify(v)}: ${entries.length} files listed`));
          const p = q.pattern as string;
          const hit = (s: string) => (q.regex ? new RegExp(p, 'i').test(s) : q.caseSensitive ? s.includes(p) : s.toLowerCase().includes(p.toLowerCase()));
          for (const l of entries[0].lines.filter((x) => x.match)) assert.ok(hit(l.text), fail(`${JSON.stringify(v)}: ${l.line}: ${l.text}`));
          calls++;
        }
      }
    } finally {
      delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES;
    }
    t.diagnostic(`reply limit ${limit} bytes (one-file replies up to ${oneFile}, all files found at least ${allFiles}): ${calls} calls, one header per query`);
  });

  it('the engine\'s lower bounds above the cap (not shown by grep_code): always above the cap, and possibly different per call', async (t) => {
    const g = new ZoektGrep({ addr: fx.server.addr, maxMatches: CAP });
    try {
      const seen: number[] = [];
      for (let i = 0; i < 10; i++) {
        const res = await g.search({ pattern: 'cap' });
        assert.ok(res.capped && res.totals.matches > CAP, `call ${i}: ${res.totals.matches} matches, capped ${res.capped}`);
        seen.push(res.totals.matches);
      }
      t.diagnostic(`lower bounds Zoekt reached for "cap" in 10 calls: ${seen.join(', ')} (${new Set(seen).size} distinct)`);
    } finally {
      g.close();
    }
  });
});

/**
 * Minified-style files (a few very long lines, each matching): Zoekt returns
 * whole lines, so under a small reply limit (CODE_SEARCH_GREP_MAX_REPLY_BYTES)
 * the files to show do not fit in one answer, though each file does.
 */
describe('grep_code when the matching lines are too long to return every file in one answer', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  const LIMIT = 150_000;
  const FOLDERS = ['min0', 'min1', 'min2'];
  /** One line of about `kb` thousand characters with few distinct trigrams (else Zoekt skips the file). */
  const minLine = (kb: number, a = 'right', b = 'needle') => Array.from({ length: Math.ceil(kb * 1000 / 15) }, (_, j) => `${a}:${j % 10},${b};`).join('');
  before(async () => {
    fx = await fixture((root) => {
      for (const [i, folder] of FOLDERS.entries()) {
        makeRepo(root, folder, {
          'dist/a.min.js': minLine(30) + '\n',
          'dist/b.min.js': `${minLine(30 + i)}\n${minLine(10)}\n`,
          'dist/c.min.js': minLine(20),
          'src/s.js': 'const x = { right: 1 }; // needle\n',
        }, { origin: `https://github.com/acme/${folder}.git` });
      }
      // One file over the limit alone, each line within it; one line over it.
      makeRepo(root, 'minmulti', { 'dist/multi.min.js': Array.from({ length: 8 }, () => minLine(30, 'lone', 'lone')).join('\n') + '\n' }, { origin: 'https://github.com/acme/minmulti.git' });
      makeRepo(root, 'minhuge', { 'dist/huge.min.js': `giant ${'xy'.repeat(200_000)}\n` }, { origin: 'https://github.com/acme/minhuge.git' });
      // Small files of many matching lines, and a repo of one long line: the files that fit hold more lines than maxTokens 1,000.
      makeRepo(root, 'minmany', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s/${String(i).padStart(2, '0')}.js`, `wide ${'w'.repeat(100)}\n`.repeat(20)])), { origin: 'https://github.com/acme/minmany.git' });
      makeRepo(root, 'minwide', { 'dist/w.min.js': minLine(40, 'wide', 'wid3') + '\n' }, { origin: 'https://github.com/acme/minwide.git' });
      return { indexed: [...FOLDERS, 'minmulti', 'minhuge', 'minmany', 'minwide'] };
    });
  });
  after(async () => {
    delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES;
    delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    await fx?.cleanup();
  });
  const underLimit = async <T>(f: () => Promise<T>): Promise<T> => {
    process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES = String(LIMIT);
    try { return await f(); } finally { delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES; }
  };
  const fewerLine = /^truncated: yes, fewer files are shown because their matching lines are very long \(minified code, for example\): all the files together are over the reply limit, so the files below are the first by repo name, then path, that fit \(of a repo over the limit by itself, those Zoekt ranks first in it when it is one index shard, else none\), not the most relevant files; the same call lists the same files( \(maxTokens [\d,]+ cut the list further; raise it, up to 50,000\))?\. Narrow the search with repos, paths or languages, or a more specific pattern, to list every file$/;
  const rankedLine = /^truncated: yes, the files below are the first by repo name, then path, that fit \(of a repo over the limit by itself, those Zoekt ranks first in it when it is one index shard, else none\), not the most relevant files: the matching lines of all the files together are very long \(minified code, for example\), over the reply limit, so they cannot be put in relevance order; the same call lists the same files( \(maxTokens [\d,]+ cut the list further; raise it, up to 50,000\))?\. Raise maxResults \(up to 500\) for more files, or narrow the search with repos, paths or languages, or a more specific pattern, to list every file$/;
  const header = (out: string) => out.split('\n').slice(0, 2).join('\n');

  it('the fixture: one file fits the limit, the files to show do not (Zoekt\'s answer sizes)', async (t) => {
    const g = new ZoektGrep({ addr: fx.server.addr });
    const sizes: number[] = [];
    const client = g.client as unknown as Record<'search', (...a: unknown[]) => Promise<Buffer>>;
    const f = client.search.bind(g.client);
    client.search = async (...a) => { const b = await f(...a); sizes.push(b.length); return b; };
    try {
      for (const q of [{ pattern: 'right.*:', regex: true }, { pattern: 'needle' }, { pattern: 'wide' }]) {
        for (const maxFiles of [1, 50]) {
          sizes.length = 0;
          await g.search(q, { maxFiles });
          assert.ok(maxFiles === 1 ? sizes[0] < LIMIT : sizes[0] > LIMIT, `${JSON.stringify(q)} maxFiles ${maxFiles}: ${sizes[0]} bytes`);
          t.diagnostic(`${JSON.stringify(q)} maxFiles ${maxFiles}: ${sizes[0]} bytes`);
        }
      }
    } finally {
      g.close();
    }
  });

  it('fewer files, as many as fit; exact totals, the same in every mode and limit; the header the same on repeats; every listed file and line a true match', async (t) => {
    const queries: Array<Record<string, unknown>> = [{ pattern: 'right.*:', regex: true }, { pattern: 'needle' }, { pattern: 'RIGHT:\\d', regex: true, repos: ['min0', 'min2'] }];
    let listed = 0;
    for (const q of queries) {
      const truth = await grep({ ...q, maxResults: 500, maxTokens: 50_000 });
      assert.ok(!truth.truncated && truth.files > 3 && truth.repos >= 2, `${JSON.stringify(q)}: ${truth.files} files`);
      const real = new Map(truth.entries.map((e) => [`${e.repo}/${e.path}`, e]));
      const variants = [{ ...q }, { ...q, mode: 'files' }, { ...q, contextLines: 3 }, { ...q, maxResults: 7, maxTokens: 1000 }, { ...q, maxResults: 500, maxTokens: 50_000 }];
      await underLimit(async () => {
        for (const v of variants) {
          const outs = [await ok(v), await ok(v)];
          assert.equal(header(outs[1]), header(outs[0]), `${JSON.stringify(v)}: header on repeat`);
          const p = parse(outs[0]);
          assert.deepEqual([p.matches, p.files, p.repos], [truth.matches, truth.files, truth.repos], `${JSON.stringify(v)}: totals`);
          assert.ok(p.shown >= 1 && p.shown < truth.files, `${JSON.stringify(v)}: ${p.shown} files shown of ${truth.files}`);
          const line = outs[0].split('\n')[1];
          assert.ok(fewerLine.test(line) || rankedLine.test(line), `${JSON.stringify(v)}: ${line}`);
          for (const e of p.entries) {
            const want = real.get(`${e.repo}/${e.path}`);
            assert.ok(want, `${JSON.stringify(v)}: ${e.repo}/${e.path} is not a matching file`);
            assert.equal(e.count, want.count, `${JSON.stringify(v)}: ${e.repo}/${e.path} count`);
            const wantLines = new Map(want.lines.map((l) => [l.line, l.text]));
            for (const l of e.lines.filter((x) => x.match)) assert.equal(l.text, wantLines.get(l.line), `${JSON.stringify(v)}: ${e.repo}/${e.path}:${l.line}`);
            listed++;
          }
          t.diagnostic(`${JSON.stringify(v)}: ${p.shown} of ${p.files} files shown`);
        }
      });
    }
    assert.ok(listed > 0);
  });

  it('the files to show fit, every file does not: those files with exact totals, saying they are ranked, not ordered by match count', async () => {
    const q = { pattern: 'right.*:', regex: true };
    const truth = await grep({ ...q, maxResults: 500 });
    const out = await underLimit(() => ok({ ...q, maxResults: 2 }));
    const p = parse(out);
    assert.deepEqual([p.matches, p.files, p.repos, p.shown], [truth.matches, truth.files, truth.repos, 2]);
    assert.match(out.split('\n')[1], rankedLine);
    // The files to show over the limit too: fewer of them.
    assert.match((await underLimit(() => ok(q))).split('\n')[1], fewerLine);
  });

  it('when maxTokens cuts the files that fit, the truncated line says so too', async () => {
    const truth = await grep({ pattern: 'wide', maxResults: 500, maxTokens: 50_000 });
    const out = await underLimit(() => ok({ pattern: 'wide', maxTokens: 1000 }));
    const p = parse(out);
    assert.deepEqual([p.matches, p.files, p.repos], [truth.matches, truth.files, truth.repos]);
    assert.match(out.split('\n')[1], /^truncated: yes, fewer files are shown because .*, not the most relevant files; the same call lists the same files \(maxTokens 1,000 cut the list further; raise it, up to 50,000\)\. Narrow the search /);
    assert.ok(estimateTokens(out) <= 1000, `${estimateTokens(out)} tokens`);
  });

  it('one file alone over the limit: its exact totals and no file, saying why; one match alone over it: refused, "narrow the search"', async () => {
    const truth = await grep({ pattern: 'lone', mode: 'files' });
    assert.deepEqual([truth.files, truth.repos, truth.matches > 8], [1, 1, true]);
    await underLimit(async () => {
      for (const mode of ['lines', 'files']) {
        const out = await ok({ pattern: 'lone', mode });
        assert.equal(out, [
          `Found ${truth.matches.toLocaleString('en-US')} matches in 1 file across 1 repo for "lone" (showing 0 files${mode === 'files' ? ', counts only' : ''})`,
          'truncated: yes, no file is shown because the matching lines are very long (minified code, for example): those of the first repos by name, and of the files ranked first in each, are over the reply limit by themselves. Narrow the search with repos, paths or languages, or a more specific pattern, to list files',
        ].join('\n'));
      }
      await fails({ pattern: 'giant' }, /^grep_code: Matches too large to return: Zoekt's answer is [\d.]+ MB, over the 0\.2 MB reply limit\. Narrow the search with repos, paths or languages, or a more specific pattern\.$/);
      assert.equal((await grep({ pattern: 'right', repos: 'min0', paths: 'src/' })).matches, 1, 'a small answer under the same limit');
    });
  });

  it('above the match cap, unchanged: the "more than <cap>" header, a sample of true matches', async () => {
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = '5';
    try {
      const want = parseCapped(await ok({ pattern: 'needle' })).header;
      assert.equal(want, ['Found more than 5 matches for "needle"', cappedLine('5')].join('\n'));
      await underLimit(async () => {
        for (const v of [{ pattern: 'needle' }, { pattern: 'needle' }, { pattern: 'needle', maxResults: 500, mode: 'files' }]) {
          const { header: h, entries } = parseCapped(await ok(v));
          assert.equal(h, want, JSON.stringify(v));
          assert.ok(entries.length >= 1);
          for (const e of entries) assert.ok(e.lines.every((l) => !l.match || l.text.includes('needle')));
        }
      });
    } finally {
      delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    }
  });

  it('a matching repo whose clone is gone is left out of the files and of the exact totals', async () => {
    const q = { pattern: 'right.*:', regex: true };
    renameSync(join(fx.root, 'min2'), join(fx.root, 'min2-moved'));
    try {
      const truth = await grep({ ...q, maxResults: 500 });
      assert.equal(truth.repos, 2);
      const p = await underLimit(() => grep(q));
      assert.deepEqual([p.matches, p.files, p.repos], [truth.matches, truth.files, truth.repos]);
      assert.ok(p.shown >= 1 && p.entries.every((e) => e.repo !== 'min2'));
    } finally {
      renameSync(join(fx.root, 'min2-moved'), join(fx.root, 'min2'));
    }
  });
});

describe('grep_code: named repos that are unknown, or whose clone has no files checked out', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  before(async () => {
    fx = await fixture((root) => {
      makeRepo(root, 'alpha', { 'a.txt': 'needle in alpha\n' }, { origin: 'https://github.com/acme/alpha.git' });
      makeRepo(root, 'beta', { 'b.txt': 'needle in beta\n' }, { origin: 'https://github.com/acme/beta.git' });
      makeRepo(root, 'gone', { 'g.txt': 'needle in gone\n' }, { origin: 'https://github.com/acme/gone.git' });
      return { indexed: ['alpha', 'beta', 'gone'] };
    });
    // After indexing: the index still holds g.txt, the clone has commits but no file checked out.
    rmSync(join(fx.root, 'gone', 'g.txt'));
  });
  after(async () => { await fx?.cleanup(); });
  const goneNote = 'Note: The clone of gone has no files checked out although the repository has commits; it can be searched once a sync restores it.';

  it('unknown names beside known ones: the known ones are searched, each unknown one noted with up to 5 close matches; all unknown: the error', async () => {
    const out = await ok({ pattern: 'needle', repos: ['alpha', 'alpah', 'initech/beta', 'zzzzzzzz'] });
    assert.equal(noLinks(out), [
      'Found 1 match in 1 file across 1 repo for "needle" (showing 1 file)',
      'truncated: no',
      'Note: Unknown repo "alpah". Close matches: alpha. Unknown repo "initech/beta": beta is indexed as github.com/acme/beta (folder beta). Unknown repo "zzzzzzzz": no indexed repo has a similar name (3 repos; list_repos lists them). Not searched; the answer covers the other named repos.',
      '',
      '### alpha/a.txt (1 match)',
      '1: needle in alpha',
    ].join('\n'));
    assert.equal(await ok({ pattern: 'needle', repos: ['alpha', 'alpah'] }), await ok({ pattern: 'needle', repos: ['alpha', 'alpah'] }), 'the same on repeat');
    const six = Array.from({ length: 6 }, (_, i) => `nope${i}`);
    assert.match(await ok({ pattern: 'needle', repos: ['beta', ...six] }), /\nNote: (Unknown repo "nope\d": no indexed repo has a similar name \(3 repos; list_repos lists them\)\. ){4}Unknown repo "nope4": [^\n]*\(and 1 more unknown repos\) Not searched; the answer covers the other named repos\.\n/);
    await fails({ pattern: 'needle', repos: ['alpah', 'initech/beta'] }, /^grep_code: Unknown repo "alpah"\. Close matches: alpha\. Unknown repo "initech\/beta": beta is indexed as github\.com\/acme\/beta \(folder beta\)\.$/);
    // A name given twice is noted once.
    assert.equal(await ok({ pattern: 'needle', repos: ['alpha', 'alpah', 'alpah'] }), await ok({ pattern: 'needle', repos: ['alpha', 'alpah'] }));
  });

  it('a named clone with commits but no files checked out: a note for it; the only repo named and no match: said plainly', async () => {
    // The index still has its file: the matches are shown, with the note.
    const p = await ok({ pattern: 'needle', repos: 'gone' });
    assert.match(p, /^Found 1 match in 1 file across 1 repo for "needle" \(showing 1 file\)\ntruncated: no\n/);
    assert.ok(p.split('\n').includes(goneNote), p);
    const two = await ok({ pattern: 'needle in a', repos: ['alpha', 'gone'] });
    assert.match(two, /^Found 1 match in 1 file across 1 repo for "needle in a"/);
    assert.ok(two.split('\n').includes(goneNote), two);
    // No match and only that repo named: the clone's state, not "0 matches".
    await fails({ pattern: 'needle in a', repos: 'gone' }, /^grep_code: The clone of gone has no files checked out although the repository has commits; it can be searched once a sync restores it\.$/);
    // With an unknown name too: both said, without "the answer covers the other named repos" (there is no answer).
    await fails({ pattern: 'needle in a', repos: ['gone', 'zzzzzzzz'] }, /^grep_code: Unknown repo "zzzzzzzz": no indexed repo has a similar name \(3 repos; list_repos lists them\)\. The clone of gone has no files checked out although the repository has commits; it can be searched once a sync restores it\.$/);
    // read_file says the same of it.
    assert.match(text((await handleFileTool('read_file', { repo: 'gone', path: 'g.txt' }, ctx())) as Result), /has no files checked out although the repository has commits/);
    // A clone with files: no note.
    assert.doesNotMatch(await ok({ pattern: 'needle', repos: 'alpha' }), /Note:/);
  });
});

/**
 * Files that tie on Zoekt's score (one file per repo, the same path and
 * position in every shard) but differ in size: Zoekt's ranking has no
 * tie-break across shards, so its first files vary between calls.
 */
describe('grep_code under the reply limit when Zoekt\'s ranking ties: the same call gives the same answer', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  const FOLDERS = Array.from({ length: 16 }, (_, i) => `tie${String(i).padStart(2, '0')}`);
  const minLine = (kb: number) => Array.from({ length: Math.ceil(kb * 1000 / 15) }, (_, j) => `right:${j % 10},needle;`).join('');
  before(async () => {
    fx = await fixture((root) => {
      for (const [i, folder] of FOLDERS.entries()) {
        makeRepo(root, folder, { 'dist/a.min.js': minLine(i % 2 === 0 ? 60 : 1) + '\n' }, { origin: `https://github.com/acme/${folder}.git` });
      }
      return { indexed: FOLDERS };
    });
  });
  after(async () => {
    delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES;
    await fx?.cleanup();
  });

  it('repeats give the same answer in every mode and limit; the files shown are the first by repo, then path, and the answer says so', async () => {
    const truth = await grep({ pattern: 'right', maxResults: 500, maxTokens: 50_000 });
    assert.deepEqual([truth.files, truth.repos, truth.truncated], [16, 16, false]);
    process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES = '100000';
    try {
      for (const v of [{ pattern: 'right', maxResults: 4 }, { pattern: 'right', maxResults: 4, mode: 'files' }, { pattern: 'right' }, { pattern: 'right', maxResults: 1 }]) {
        const outs = new Set<string>();
        for (let i = 0; i < 15; i++) outs.add(await ok(v));
        assert.equal(outs.size, 1, `${JSON.stringify(v)}: ${outs.size} different answers in 15 calls:\n${[...outs].map((o) => o.split('\n').slice(0, 2).join(' | ')).join('\n')}`);
        const out = [...outs][0];
        const p = parse(out);
        assert.deepEqual([p.matches, p.files, p.repos], [truth.matches, truth.files, truth.repos], `${JSON.stringify(v)}: totals`);
        assert.ok(p.shown >= 1 && p.shown < truth.files, `${JSON.stringify(v)}: ${p.shown} shown`);
        // Each even repo's answer (a 60 KB line of 4,000 matches) is over the limit by itself: skipped.
        assert.deepEqual(p.entries.map((e) => `${e.repo}/${e.path}`).sort(), FOLDERS.filter((_, i) => i % 2 === 1).slice(0, p.shown).map((f) => `${f}/dist/a.min.js`), `${JSON.stringify(v)}: the first by repo, then path`);
        assert.match(out.split('\n')[1], /^truncated: yes, .*the first by repo name, then path/, JSON.stringify(v));
      }
    } finally {
      delete process.env.CODE_SEARCH_GREP_MAX_REPLY_BYTES;
    }
  });
});

describe('grep_code above 100,000 matches and below the match cap: not every file is fetched; the files shown are the first by repo, then path', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  before(async () => {
    fx = await fixture((root) => {
      makeRepo(root, 'ma', { 'a1.txt': 'hit\n', 'a2.txt': 'hit\n' }, { origin: 'https://github.com/acme/ma.git' });
      makeRepo(root, 'mb', { 'big.txt': 'hit\n'.repeat(99_998) }, { origin: 'https://github.com/acme/mb.git' });
      makeRepo(root, 'mc', { 'c.txt': 'hit\nhit\n' }, { origin: 'https://github.com/acme/mc.git' });
      return { indexed: ['ma', 'mb', 'mc'] };
    });
  });
  after(async () => { await fx?.cleanup(); });
  const files = (out: string) => parse(out).entries.map((e) => `${e.repo}/${e.path} ${e.count}`);

  it('100,002 matches: exact totals, the first files by repo and path, said so, the same on repeats; 100,000: the top-scored files', async () => {
    for (const v of [{ pattern: 'hit', maxResults: 2 }, { pattern: 'hit', maxResults: 2, mode: 'files' }, { pattern: 'hit', maxResults: 1, mode: 'files' }]) {
      const outs = new Set<string>();
      for (let i = 0; i < 5; i++) outs.add(await ok(v));
      assert.equal(outs.size, 1, `${JSON.stringify(v)}: ${outs.size} different answers in 5 calls`);
      const out = [...outs][0];
      const p = parse(out);
      assert.deepEqual([p.matches, p.files, p.repos], [100_002, 4, 3], JSON.stringify(v));
      assert.deepEqual(files(out), ['ma/a1.txt 1', 'ma/a2.txt 1'].slice(0, v.maxResults), JSON.stringify(v));
      assert.match(out.split('\n')[1], /^truncated: yes, the files below are the first by repo name, then path, not the most relevant files: the search has more than 100,000 matches, too many to fetch every file in time and put them in relevance order; the same call lists the same files\. Raise maxResults \(up to 500\) for more files, or narrow the search with repos, paths or languages, or a more specific pattern, to list the most relevant files first$/, JSON.stringify(v));
    }
    // 100,000 matches: every file fetched, the top-scored first.
    const out = await ok({ pattern: 'hit', repos: ['ma', 'mb'], maxResults: 1, mode: 'files' });
    assert.deepEqual([parse(out).matches, files(out)], [100_000, ['ma/a1.txt 1']]);
    assert.match(out.split('\n')[1], /^truncated: yes, 2 more files not shown \(maxResults 1;/);
  });
});

describe('grep_code over the whole index: a clone folder resolving outside the clone root, or gone, is not shown', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  let outside: string;
  before(async () => {
    outside = tmpDir('grep-outside-');
    makeRepo(outside, 'other', { 'o.txt': 'OUTSIDE-SECRET needle\n' }, { origin: 'https://github.com/acme/other.git' });
    fx = await fixture((root) => {
      makeRepo(root, 'inside', { 'i.txt': 'inside needle\n' }, { origin: 'https://github.com/acme/inside.git' });
      symlinkSync(join(outside, 'other'), join(root, 'linkedrepo')); // indexed through the link, as an indexer walking the root would
      return { indexed: ['inside', 'linkedrepo'] };
    });
  });
  after(async () => {
    await fx?.cleanup();
    if (outside) rmSync(outside, { recursive: true, force: true });
  });

  it('its files are left out of every answer and its totals, as read_file, list_tree and a named search refuse it', async () => {
    const g = new ZoektGrep({ addr: fx.server.addr });
    try {
      const engine = await g.search({ pattern: 'needle' });
      assert.deepEqual(engine.files.map((f) => `${f.repo}/${f.path}`).sort(), ['inside/i.txt', 'linkedrepo/o.txt'], 'the index holds both');
    } finally {
      g.close();
    }
    for (const mode of ['lines', 'files']) {
      for (const maxResults of [1, 500]) {
        const p = await grep({ pattern: 'needle', mode, maxResults });
        assert.deepEqual([p.matches, p.files, p.repos, where(p)], [1, 1, 1, ['inside/i.txt:1']], `${mode} ${maxResults}`);
      }
    }
    assert.equal((await grep({ pattern: 'OUTSIDE-SECRET' })).matches, 0);
    try { // above a match cap of 2: the sample leaves it out too
      process.env.CODE_SEARCH_GREP_MAX_MATCHES = '2';
      for (let i = 0; i < 3; i++) assert.ok(parseCapped(await ok({ pattern: 'e', maxResults: 500 })).entries.every((e) => e.repo === 'inside'));
    } finally {
      delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    }
    const refused = /Repo folder linkedrepo does not resolve to a directory inside the clone root: refused\.$/;
    await fails({ pattern: 'needle', repos: 'linkedrepo' }, refused);
    assert.match(text((await handleFileTool('read_file', { repo: 'linkedrepo', path: 'o.txt' }, ctx())) as Result), refused);
    // A folder the index still holds but whose clone is gone (removed since the last index run) is not shown either.
    renameSync(join(fx.root, 'inside'), join(fx.root, 'inside-moved'));
    try {
      assert.equal((await grep({ pattern: 'needle' })).matches, 0);
    } finally {
      renameSync(join(fx.root, 'inside-moved'), join(fx.root, 'inside'));
    }
    assert.equal((await grep({ pattern: 'needle' })).matches, 1);
  });
});

/** Repos big enough that a full regex scan takes a while: the time limit, the client going away, and the concurrency limit. */
describe('grep_code under load on a real zoekt-webserver', { skip }, () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  const HEAVY = '[a-z]+[0-9]{3}z'; // no trigram to filter by: every document is scanned
  before(async () => {
    fx = await fixture((root) => {
      const folders = Array.from({ length: 6 }, (_, k) => `heavy${k}`);
      for (const [k, folder] of folders.entries()) {
        makeRepo(root, folder, Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.txt`, `row ${k}${i} abc123z\n` + 'lorem ipsum dolor 12 sit amet\n'.repeat(50_000)])));
      }
      return { indexed: folders };
    });
  });
  after(async () => {
    delete process.env.CODE_SEARCH_GREP_TIMEOUT_MS;
    delete process.env.CODE_SEARCH_GREP_CONCURRENCY;
    delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    await fx?.cleanup();
  });

  /** zoekt-webserver's CPU time (s) and resident memory (MiB), from ps. */
  const usage = (): { cpu: number; rssMiB: number } => {
    const [time, rss] = execFileSync('ps', ['-o', 'time=,rss=', '-p', String(fx.server.pid)], { encoding: 'utf8' }).trim().split(/\s+/);
    const parts = time.split(':').map(Number); // [[h:]m:]s.cc
    return { cpu: parts.reduce((a, x) => a * 60 + x, 0), rssMiB: Number(rss) / 1024 };
  };
  /** Zoekt has no search running: its own gauges. */
  const zoektIdle = async (): Promise<void> => {
    const m = await fx.server.metrics();
    assert.equal(m.get('zoekt_search_running'), 0, 'zoekt_search_running');
    assert.equal(m.get('zoekt_search_shard_running'), 0, 'zoekt_search_shard_running');
  };

  it('stops at CODE_SEARCH_GREP_TIMEOUT_MS and says so, with the partial counts as lower bounds; Zoekt has stopped too', async () => {
    const full = await grep({ pattern: HEAVY, regex: true });
    assert.deepEqual([full.matches, full.files, full.repos], [24, 24, 6]);
    process.env.CODE_SEARCH_GREP_TIMEOUT_MS = '15';
    try {
      await call({ pattern: 'abc123z', repos: 'heavy0' }); // loads the new engine's repo list (whatever its answer), so the budget goes to the search
      const t0 = Date.now();
      const out = await fails({ pattern: HEAVY, regex: true }, /^grep_code: Search stopped at the 15 ms time limit; partial counts when it stopped \(more may exist\): at least \d+ matches in \d+ files across \d+ repos\. Narrow the search/);
      assert.ok(Date.now() - t0 < 15 + 2_000 + 1_000, `${Date.now() - t0} ms`);
      const [m, f] = /at least (\d+) matches in (\d+) files/.exec(out)!.slice(1).map(Number);
      assert.ok(m <= 24 && f <= 24, out);
      // Zoekt answered (the partial counts are its answer) and does no more work for the call.
      await zoektIdle();
      const a = usage();
      await new Promise((r) => setTimeout(r, 500));
      const b = usage();
      assert.ok(b.cpu - a.cpu < 0.1, `zoekt-webserver used ${(b.cpu - a.cpu).toFixed(2)} s of CPU in the 500 ms after the answer`);
    } finally {
      delete process.env.CODE_SEARCH_GREP_TIMEOUT_MS;
    }
  });

  it('the match cap across shards: exact at it and one below, "more than <cap>" one above (24 matches in 6 repos)', async () => {
    try {
      for (const cap of ['24', '25']) {
        process.env.CODE_SEARCH_GREP_MAX_MATCHES = cap;
        const p = await grep({ pattern: 'abc123z', mode: 'files' });
        assert.deepEqual([p.matches, p.files, p.repos, p.truncated], [24, 24, 6, false], cap);
      }
      process.env.CODE_SEARCH_GREP_MAX_MATCHES = '23';
      assert.equal(parseCapped(await ok({ pattern: 'abc123z', mode: 'files' })).header, `Found more than 23 matches for "abc123z"\n${cappedLine('23')}`);
    } finally {
      delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    }
  });

  it('a pattern matching almost everything (3.6 million matches): "more than 100,000" at a cap of 100,000, answered fast, Zoekt\'s memory bounded and idle after', async (t) => {
    // "o" is 3 times on each of the 1.2 million lines. A cap of 100,000 (the default is 1,000,000): every shard
    // stops after its first file (150,001 matches), so Zoekt finds 900,006 at most and answers.
    process.env.CODE_SEARCH_GREP_MAX_MATCHES = '100000';
    const before0 = usage();
    let peak = before0.rssMiB;
    const sampler = setInterval(() => { try { peak = Math.max(peak, usage().rssMiB); } catch { /* exited */ } }, 25);
    const t0 = Date.now();
    let out: string;
    try {
      out = await ok({ pattern: 'o', maxResults: 500, maxTokens: 50_000 });
    } finally {
      clearInterval(sampler);
      delete process.env.CODE_SEARCH_GREP_MAX_MATCHES;
    }
    const ms = Date.now() - t0;
    t.diagnostic(`answered in ${ms} ms; zoekt-webserver RSS ${Math.round(before0.rssMiB)} MiB before, peak ${Math.round(peak)} MiB`);
    const capped = parseCapped(out);
    assert.equal(capped.header, `Found more than 100,000 matches for "o"\n${cappedLine('100,000')}`);
    assert.ok(capped.entries.length > 0, 'a sample of files is shown');
    assert.ok(estimateTokens(out) <= 50_000, `${estimateTokens(out)} tokens`);
    assert.ok(ms < 5_000, `${ms} ms`);
    // Measured here: about 350 MiB with the cap, about 1,470 MiB without it (3.6 million matches).
    assert.ok(peak - before0.rssMiB < 800, `zoekt-webserver grew by ${Math.round(peak - before0.rssMiB)} MiB (from ${Math.round(before0.rssMiB)} MiB)`);
    await zoektIdle();
    const a = usage();
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(usage().cpu - a.cpu < 0.1, 'zoekt-webserver idle after the answer');
  });

  it('a client that goes away cancels its grep; the next one is served', async () => {
    const ctrl = new AbortController();
    const p = call({ pattern: HEAVY, regex: true }, ctx(), ctrl.signal);
    setTimeout(() => ctrl.abort(), 5);
    assert.match(text(await p), /^grep_code: cancelled by the client\.$/);
    assert.equal((await grep({ pattern: 'abc123z', repos: 'heavy1' })).matches, 4);
  });

  it('beyond CODE_SEARCH_GREP_CONCURRENCY greps queue (16), beyond the queue they are told busy; every admitted one is exact', async () => {
    process.env.CODE_SEARCH_GREP_CONCURRENCY = '2';
    try {
      const outs = await Promise.all(Array.from({ length: 2 + 16 + 3 }, () => call({ pattern: HEAVY, regex: true, mode: 'files' })));
      const busy = outs.filter((o) => o.isError);
      assert.equal(busy.length, 3, busy.map(text).join('\n'));
      for (const b of busy) assert.equal(text(b), 'grep_code: Busy: 2 greps are running and 16 are waiting. Retry shortly.');
      for (const o of outs.filter((x) => !x.isError)) assert.equal(parse(text(o)).matches, 24);
    } finally {
      delete process.env.CODE_SEARCH_GREP_CONCURRENCY;
    }
  });
});
