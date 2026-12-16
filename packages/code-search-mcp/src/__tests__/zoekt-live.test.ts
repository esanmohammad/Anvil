/**
 * ZoektGrep against a real zoekt-webserver (zoekt @ 2566953f),
 * on git repos built here and indexed with the usual flags. Skipped, with
 * the reason, when the binaries are not found (scripts/build-zoekt.sh).
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GrepError, GrepTimeoutError, LINE_CUT_MARKER, LINE_TEXT_MAX_CHARS, UnknownLanguageError, ZoektGrep, applyLimits, compareFiles, escapeRe2,
  type GrepQuery, type GrepResult,
} from '../zoekt/index.js';
import { ZOEKT_SKIP_REASON, rng, zoektFixture } from './_zoekt.js';

const skip = ZOEKT_SKIP_REASON;
const MIB = 1024 * 1024;
const LONG_LINE = 'q' + '0123456789'.repeat(150); // 1,501 characters
const LONG_PATTERN = LONG_LINE.slice(1); // 1,500

function edgeFile(): string {
  return [
    '-v flag and --help',                                         // 1
    'say "hi" to \'you\'',                                        // 2
    'path a\\b and \\(x',                                         // 3
    'price $HOME $5',                                             // 4
    'run `cmd` now',                                              // 5
    'call foo(bar) and foo[0] and a.b*c+d?',                      // 6
    'func (h *Ping) ServeHTTP(w http.ResponseWriter, r *http.Request) {', // 7
    'first half',                                                 // 8
    'second half',                                                // 9
    'café Ünïcode 日本語',                                         // 10
    '   ',                                                        // 11
    'tab\there',                                                  // 12
    LONG_LINE,                                                    // 13
    'axbxc',                                                      // 14
  ].join('\n') + '\n';
}

/** More than 20,000 distinct trigrams: Zoekt skips it (tooManyTrigrams). */
function minified(): string {
  const r = rng(7);
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';
  let s = 'var needle=1;';
  for (let i = 0; i < 40_000; i++) s += abc[Math.floor(r() * abc.length)];
  return s;
}

/** Exactly 2 MiB on one line (Zoekt keeps a file of exactly -file_limit bytes). */
function twoMibLine(): string {
  const head = 'needle ';
  return head + 'ab '.repeat(Math.ceil(2 * MIB / 3)).slice(0, 2 * MIB - head.length);
}

const ALPHA: Record<string, string | Buffer> = {
  'src/edge.txt': edgeFile(),
  'src/main.go': 'package main\n\nimport "net/http"\n\nfunc main() {}\n',
  'src/app.ts': 'export const needle = 1;\n',
  'src/app.tsx': 'export const Needle = () => null; // needle\n',
  'lib/util.js': 'module.exports = { needle: true };\n',
  'README.md': '# needle\n',
  'go.mod': 'module example.com/needle\n',
  'Dockerfile': 'FROM scratch\n# needle\n',
  'internal/a.go': 'package internal // needle\n',
  'internal/x/y.go': 'package x // needle\n',
  'pkg/internal/b.go': 'package internal // needle\n',
  'internalx/c.go': 'package internalx // needle\n',
  'deep/a/b/c/d.go': 'package c // needle\n',
  'app/[id]/page.tsx': 'export default function Page() { return "needle"; }\n',
  'quote\'s/"dir"/file.md': 'quoted needle\n',
  'docs/READ ME.md': 'spaced needle\n',
  'crlf.txt': 'needle one\r\nneedle two\r\n',
  'bom.go': '﻿package needle\n',
  'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...Buffer.from('needle\n')]),
  'noeol.txt': 'last needle',
  'empty.txt': '',
  'lfs.txt': 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n',
  'notindexed.md': 'NOT-INDEXED: contains binary content\nreal text, not a placeholder\n',
  'placeholder-exact.txt': 'NOT-INDEXED: contains binary content',
  'binary.bin': Buffer.from('needle\0needle\n'),
  'nul-first.txt': Buffer.from('\0needle at start\n'),
  'big.txt': 'needle\n' + 'a'.repeat(2 * MIB),
  'tiny1.txt': 'n',
  'tiny2.txt': 'ne',
  'minified.js': minified(),
  'two-mib-line.txt': twoMibLine(),
  'case.txt': 'Hello\nhello\nHELLO\n',
  'fold.txt': 'İstanbul city\nistanbul lower\nſtop long s\nstop plain\nKelvin sign\nkelvin plain\n',
  'regex.txt': 'BEGIN\nmiddle\nEND\n',
  'ctx.txt': Array.from({ length: 20 }, (_, i) => ([1, 5, 6, 20].includes(i + 1) ? `HIT ${i + 1}` : `line ${i + 1}`)).join('\n') + '\n',
};

describe('ZoektGrep on a real zoekt-webserver', { skip }, () => {
  let fx: Awaited<ReturnType<typeof zoektFixture>>;
  let grep: ZoektGrep;
  const search = (q: GrepQuery) => grep.search(q);
  const where = (r: GrepResult) => r.files.map((f) => `${f.repo}/${f.path}:${f.matchCount}`).sort();
  const lines = (r: GrepResult, path: string) => r.files.find((f) => f.path === path)?.matchLines;

  before(async () => {
    fx = await zoektFixture([
      { folder: 'alpha', files: ALPHA, origin: 'https://github.com/acme/alpha.git' },
      { folder: 'beta', files: { 'x.py': 'needle = 1\n', 'y.go': 'package y // needle\n', internal: 'needle in a file named internal\n' } },
      { folder: 'accounts-service', files: { 'svc.go': 'package svc // needle\n' }, origin: 'git@github.com:acme/accounts-service.git' },
      { folder: 'accounts-service-v2', files: { 'svc.go': 'package svc // needle\n' } },
      { folder: 'many', files: { 'hits1.txt': 'hit\n'.repeat(80_000), 'hits2.txt': 'hit\n'.repeat(80_000) } },
    ]);
    grep = new ZoektGrep({ addr: fx.addr, timeoutMs: 30_000 });
  });
  after(async () => { grep?.close(); await fx?.cleanup(); });

  describe('patterns', () => {
    const edge = async (pattern: string, regex = false) => lines(await search({ pattern, regex, repos: ['alpha'], paths: ['src/edge.txt'] }), 'src/edge.txt');

    it('treats every literal as text: leading -, quotes, backslashes, $, backticks, metacharacters', async () => {
      assert.deepEqual(await edge('-v'), [1]);
      assert.deepEqual(await edge('--help'), [1]);
      assert.deepEqual(await edge('say "hi"'), [2]);
      assert.deepEqual(await edge("'you'"), [2]);
      assert.deepEqual(await edge('a\\b'), [3]);
      assert.deepEqual(await edge('\\(x'), [3]);
      assert.deepEqual(await edge('$HOME'), [4]);
      assert.deepEqual(await edge('`cmd`'), [5]);
      assert.deepEqual(await edge('foo(bar)'), [6]);
      assert.deepEqual(await edge('foo[0]'), [6]);
      assert.deepEqual(await edge('a.b*c+d?'), [6]);
      assert.deepEqual(await edge('a.b'), [6], 'a literal "." does not match "x"');
      assert.deepEqual(await edge('a.b', true), [3, 6, 14], 'the regex does (line 3 has "a\\b")');
      assert.deepEqual(await edge('tab\there'), [12]);
    });

    it('lists a line for every counted line, also a zero-width match at the end of a file or in an empty file', async () => {
      const check = async (pattern: string, path: string, want: Array<[number, string]>) => {
        const r = await search({ pattern, regex: true, repos: ['alpha'], paths: [path] });
        const f = r.files.find((x) => x.path === path);
        assert.ok(f, `${pattern} on ${path}: no file`);
        assert.deepEqual(f.lines.filter((l) => l.match).map((l) => l.line), [...f.matchLines], `${pattern} on ${path}`);
        assert.deepEqual(f.lines.map((l) => [l.line, l.text]), want, `${pattern} on ${path}`);
      };
      await check('^', 'regex.txt', [[1, 'BEGIN'], [2, 'middle'], [3, 'END'], [4, '']]);
      await check('\\z', 'regex.txt', [[4, '']]);
      await check('^', 'empty.txt', [[1, '']]);
      await check('\\z', 'empty.txt', [[1, '']]);
      await check('$', 'noeol.txt', [[1, 'last needle']]);
    });

    it('finds a literal that spans a newline as one match over both lines', async () => {
      const r = await search({ pattern: 'first half\nsecond half', repos: ['alpha'] });
      assert.deepEqual(where(r), ['alpha/src/edge.txt:1']);
      assert.deepEqual(lines(r, 'src/edge.txt'), [8, 9]);
    });

    it('searches whitespace as given, never trimmed', async () => {
      const r = await search({ pattern: '   ', repos: ['alpha'], paths: ['src/edge.txt'] });
      assert.deepEqual(lines(r, 'src/edge.txt'), [11]);
    });

    it('rejects an empty pattern and an invalid regex with the parser message', async () => {
      await assert.rejects(search({ pattern: '' }), (e) => e instanceof GrepError && e.code === 'empty_pattern');
      await assert.rejects(search({ pattern: 'foo(', regex: true }), (e) => e instanceof GrepError && e.code === 'invalid_regex' && e.message === 'error parsing regexp: missing closing ): `foo(`');
      await assert.rejects(search({ pattern: 'a{0,1001}', regex: true }), (e) => e instanceof GrepError && e.message === 'error parsing regexp: invalid repeat count: `{0,1001}`');
    });

    it('answers a valid regex Zoekt reduces to "every file" with its own code, not invalid_regex; other empty-matching regexes count', async () => {
      await assert.rejects(search({ pattern: '(?:)', regex: true }), (e) => e instanceof GrepError && e.code === 'empty_match_regex' && /valid but Zoekt reduces it to "every file"/.test(e.message));
      // x{0} and x* match the empty string at every position: zero-width matches, each counted.
      const at = async (pattern: string) => (await search({ pattern, regex: true, repos: ['alpha'], paths: ['regex.txt'] })).totals.matches;
      assert.equal(await at('x{0}'), 'BEGIN\nmiddle\nEND\n'.length + 1);
      assert.equal(await at('x{0}'), await at('x*'));
    });

    it('runs a regex with an escaped pointer receiver', async () => {
      assert.deepEqual(await edge('func \\(\\w+ \\*?\\w+\\) ServeHTTP\\(', true), [7]);
    });

    it('matches non-ASCII text, case-insensitively by default', async () => {
      assert.deepEqual(await edge('café'), [10]);
      assert.deepEqual(await edge('ÜNÏCODE'), [10]);
      assert.deepEqual(await edge('日本語'), [10]);
    });

    it('takes a pattern over 1,000 characters, literal and regex', async () => {
      assert.deepEqual(await edge(LONG_PATTERN), [13]);
      assert.deepEqual(await edge(escapeRe2(LONG_PATTERN), true), [13]);
    });

    it('counts a pattern that matches almost every line exactly', async () => {
      const r = await search({ pattern: 'e', repos: ['alpha'], paths: ['src/edge.txt'] });
      const text = edgeFile().toLowerCase();
      assert.equal(r.totals.matches, text.split('e').length - 1);
      assert.deepEqual(lines(r, 'src/edge.txt'), edgeFile().split('\n').map((l, i) => (l.toLowerCase().includes('e') ? i + 1 : 0)).filter(Boolean));
    });

    it('runs [\\s\\S]{0,900} (it crashed Zoekt\'s query-string path)', async () => {
      const r = await search({ pattern: 'BEGIN[\\s\\S]{0,900}END', regex: true, repos: ['alpha'] });
      assert.deepEqual(where(r), ['alpha/regex.txt:1']);
      assert.deepEqual(lines(r, 'regex.txt'), [1, 2, 3]);
    });

    it('honours (?i) even with caseSensitive true; case rules otherwise', async () => {
      const q = { repos: ['alpha'], paths: ['case.txt'] };
      assert.deepEqual(lines(await search({ ...q, pattern: 'hello' }), 'case.txt'), [1, 2, 3]);
      assert.deepEqual(lines(await search({ ...q, pattern: 'hello', caseSensitive: true }), 'case.txt'), [2]);
      assert.deepEqual(lines(await search({ ...q, pattern: '(?i)hello', regex: true, caseSensitive: true }), 'case.txt'), [1, 2, 3]);
      assert.deepEqual(lines(await search({ ...q, pattern: 'hel+o', regex: true, caseSensitive: true }), 'case.txt'), [2]);
    });

    it('pins how Zoekt folds Turkish dotted I, long s and the Kelvin sign (differs from unicode.ToLower in places)', async () => {
      const fold = async (pattern: string, regex = false) => lines(await search({ pattern, regex, repos: ['alpha'], paths: ['fold.txt'] }), 'fold.txt') ?? [];
      // fold.txt: 1 "İstanbul city", 2 "istanbul lower", 3 "ſtop long s", 4 "stop plain", 5 "Kelvin" with U+212A, 6 "kelvin plain".
      // unicode.ToLower on both sides would give [1, 2] for "istanbul" and "İstanbul":
      // Zoekt looks trigrams up by simple case folding, and İ (U+0130) has no fold partner.
      assert.deepEqual(await fold('istanbul'), [2], 'ToLower: [1, 2]');
      assert.deepEqual(await fold('İstanbul'), [1], 'ToLower: [1, 2]');
      // Same as ToLower: ToLower(ſ) is ſ, ToLower(K sign) is k.
      assert.deepEqual(await fold('stop'), [4]);
      assert.deepEqual(await fold('ſtop'), [3]);
      assert.deepEqual(await fold('kelvin'), [5, 6]);
      // A case-insensitive literal regex is run as a substring: Go's (?i)ſtop would match line 3 too (ToLower: [3, 4]).
      assert.deepEqual(await fold('(?i)ſtop', true), [4], 'ToLower: [3, 4]');
      // A one-letter regex keeps regex folding: (?i)s matches ſ.
      assert.deepEqual(await fold('(?i)s', true), [1, 2, 3, 4, 5]);
    });
  });

  describe('file content', () => {
    let needle: GrepResult;
    before(async () => { needle = await search({ pattern: 'needle', repos: ['alpha'] }); });

    it('leaves out every file Zoekt skipped at index time', () => {
      const paths = needle.files.map((f) => f.path);
      for (const p of ['binary.bin', 'big.txt', 'tiny1.txt', 'tiny2.txt', 'minified.js']) assert.ok(!paths.includes(p), p);
      for (const p of ['nul-first.txt', 'two-mib-line.txt', 'crlf.txt', 'bom.go', 'latin1.txt', 'noeol.txt']) assert.ok(paths.includes(p), p);
    });

    it('never answers with a NOT-INDEXED placeholder, but finds a real file containing that text', async () => {
      for (const p of ['contains binary content', 'NOT-INDEXED', 'NOT-INDEXED: contains binary content']) {
        assert.deepEqual(where(await search({ pattern: p })), ['alpha/notindexed.md:1'], p);
      }
      for (const p of ['exceeds the maximum size limit', 'contains too few trigrams', 'contains too many trigrams', 'object missing from repository']) {
        assert.deepEqual(where(await search({ pattern: p })), [], p);
      }
      assert.deepEqual(where(await search({ pattern: 'NOT-INDEXED: .*', regex: true })), ['alpha/notindexed.md:1']);
      // Known limit: a real file whose whole content is exactly a placeholder string
      // cannot be told from a placeholder through Zoekt's API, and is left out too.
      assert.ok(!where(await search({ pattern: 'NOT-INDEXED' })).some((w) => w.startsWith('alpha/placeholder-exact.txt')));
    });

    it('drops "\\r" of CRLF lines, keeps a BOM, reads invalid UTF-8 as U+FFFD, finds text with no final newline', () => {
      const text = (p: string) => needle.files.find((f) => f.path === p)!.lines.map((l) => l.text);
      assert.deepEqual(text('crlf.txt'), ['needle one', 'needle two']);
      assert.deepEqual(text('bom.go'), ['﻿package needle']);
      assert.deepEqual(text('latin1.txt'), ['caf� needle']);
      assert.deepEqual(text('noeol.txt'), ['last needle']);
      assert.deepEqual(text('nul-first.txt'), ['\0needle at start']);
    });

    it('cuts a multi-megabyte line at 300 characters with the marker', () => {
      const f = needle.files.find((x) => x.path === 'two-mib-line.txt')!;
      assert.equal(f.lines.length, 1);
      assert.equal(f.lines[0].cut, true);
      assert.equal(f.lines[0].text, twoMibLine().slice(0, LINE_TEXT_MAX_CHARS) + LINE_CUT_MARKER);
    });

    it('searches a Git LFS pointer file as the text it is', async () => {
      assert.deepEqual(where(await search({ pattern: 'git-lfs.github.com/spec', repos: ['alpha'] })), ['alpha/lfs.txt:1']);
    });

    it('counts exactly up to maxMatches and stops above it (160,000 matches, two files, one shard)', async () => {
      const capped = async (maxMatches: number) => {
        const g = new ZoektGrep({ addr: fx.addr, timeoutMs: 30_000, maxMatches });
        try { return await g.search({ pattern: 'hit', repos: ['many'] }); } finally { g.close(); }
      };
      for (const maxMatches of [160_000, 160_001, 1_000_000]) { // at the cap, one below it, far below it
        const r = await capped(maxMatches);
        assert.deepEqual([r.capped, r.totals], [false, { matches: 160_000, files: 2, repos: 1 }], String(maxMatches));
        assert.deepEqual(where(r), ['many/hits1.txt:80000', 'many/hits2.txt:80000']);
        assert.equal(r.files[0].matchLines.length, 80_000);
      }
      // One above: the true total is over the cap, so the answer is capped (here every match was found).
      assert.deepEqual(await capped(159_999).then((r) => [r.capped, r.totals]), [true, { matches: 160_000, files: 2, repos: 1 }]);
      // Far above: the shard stops before its second file (80,000 >= 50,001), a lower bound.
      const low = await capped(50_000);
      assert.deepEqual([low.capped, low.totals.matches, low.totals.files], [true, 80_000, 1]);
      // The default, 1,000,000: 160,000 is under it.
      assert.deepEqual([(await search({ pattern: 'hit', repos: ['many'] })).capped, grep.maxMatches], [false, 1_000_000]);
    });
  });

  describe('filters', () => {
    const paths = async (globs: string[], extra: Partial<GrepQuery> = {}) => where(await search({ pattern: 'needle', repos: ['alpha', 'beta'], paths: globs, ...extra }));

    it('selects repos by exact folder name, never by prefix', async () => {
      assert.deepEqual(where(await search({ pattern: 'needle', repos: ['accounts-service'] })), ['accounts-service/svc.go:1']);
      assert.deepEqual(where(await search({ pattern: 'needle', repos: ['accounts-service-v2'] })), ['accounts-service-v2/svc.go:1']);
      assert.deepEqual(where(await search({ pattern: 'svc', repos: ['accounts-service', 'accounts-service-v2'] })), ['accounts-service-v2/svc.go:1', 'accounts-service/svc.go:1']);
      await assert.rejects(search({ pattern: 'needle', repos: ['accounts'] }), (e) => e instanceof GrepError && e.code === 'repo_not_indexed');
    });

    it('reads a directory glob as everything under it, from the repo root', async () => {
      assert.deepEqual(await paths(['internal/']), ['alpha/internal/a.go:1', 'alpha/internal/x/y.go:1']);
      assert.deepEqual(await paths(['internal']), ['alpha/internal/a.go:1', 'alpha/internal/x/y.go:1', 'beta/internal:1']);
      assert.deepEqual(await paths(['**/internal/']), ['alpha/internal/a.go:1', 'alpha/internal/x/y.go:1', 'alpha/pkg/internal/b.go:1']);
      assert.deepEqual(await paths(['deep/']), ['alpha/deep/a/b/c/d.go:1']);
    });

    it('reads * within a directory and ** across directories', async () => {
      assert.deepEqual(await paths(['*.go']), ['alpha/bom.go:1', 'beta/y.go:1']);
      assert.deepEqual(await paths(['src/*.ts', 'lib/*']), ['alpha/lib/util.js:1', 'alpha/src/app.ts:1']);
      assert.deepEqual((await paths(['**/*.go'])).length, 7);
      assert.deepEqual(await paths(['src/app.{ts,tsx}']), ['alpha/src/app.ts:1', 'alpha/src/app.tsx:2']);
    });

    it('matches quotes, spaces and escaped glob characters in real names', async () => {
      assert.deepEqual(await paths(['quote\'s/"dir"/']), ['alpha/quote\'s/"dir"/file.md:1']);
      assert.deepEqual(await paths(['docs/READ ME.md']), ['alpha/docs/READ ME.md:1']);
      assert.deepEqual(await paths(['app/\\[id\\]/*']), ['alpha/app/[id]/page.tsx:1']);
      assert.deepEqual(await paths(['app/[id]/*']), [], 'unescaped, [id] is a one-character set');
    });

    it('applies the case rule of the search to paths', async () => {
      assert.deepEqual(await paths(['DOCS/']), ['alpha/docs/READ ME.md:1']);
      assert.deepEqual(await paths(['DOCS/'], { caseSensitive: true }), []);
    });

    it('filters by language name or alias, any of them', async () => {
      const go = where(await search({ pattern: 'needle', languages: ['golang'] }));
      assert.ok(go.length >= 9 && go.every((w) => /\.go:/.test(w)), go.join());
      assert.deepEqual(where(await search({ pattern: 'needle', repos: ['alpha'], languages: ['typescript', 'TSX'] })), ['alpha/app/[id]/page.tsx:1', 'alpha/src/app.ts:1', 'alpha/src/app.tsx:2']);
      assert.deepEqual(where(await search({ pattern: 'needle', repos: ['alpha'], languages: ['Dockerfile', 'Go Module'] })), ['alpha/Dockerfile:1', 'alpha/go.mod:1']);
    });

    it('returns nothing, not an error, for a language no file has; rejects an unknown one with close names', async () => {
      const r = await search({ pattern: 'needle', languages: ['Haskell'] });
      assert.deepEqual(r.totals, { matches: 0, files: 0, repos: 0 });
      await assert.rejects(search({ pattern: 'needle', languages: ['golan'] }), (e) => e instanceof UnknownLanguageError && e.unknown[0].suggestions.includes('Go'));
      const mixed = await search({ pattern: 'needle', repos: ['beta'], languages: ['golang', 'JSX'] });
      assert.deepEqual(where(mixed), ['beta/y.go:1']);
      assert.equal(mixed.unknownLanguages[0].value, 'JSX');
    });

    it('combines repos, paths and languages', async () => {
      assert.deepEqual(where(await search({ pattern: 'needle', repos: ['alpha', 'beta'], paths: ['**/internal/**'], languages: ['go'] })), ['alpha/internal/a.go:1', 'alpha/internal/x/y.go:1', 'alpha/pkg/internal/b.go:1']);
    });
  });

  describe('output', () => {
    it('adds context lines, each line once, and marks the matching ones', async () => {
      const r = await search({ pattern: 'HIT', caseSensitive: true, repos: ['alpha'], paths: ['ctx.txt'], contextLines: 2 });
      const f = r.files[0];
      assert.deepEqual(f.matchLines, [1, 5, 6, 20]);
      assert.deepEqual(f.lines.map((l) => `${l.line}${l.match ? '*' : ''}`), ['1*', '2', '3', '4', '5*', '6*', '7', '8', '18', '19', '20*']);
      assert.equal(f.lines[0].text, 'HIT 1');
      // Serializable without the response buffer behind it.
      assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(f))).sort(), ['commit', 'language', 'lines', 'matchCount', 'matchLines', 'path', 'repo']);
      const none = await search({ pattern: 'HIT', caseSensitive: true, repos: ['alpha'], paths: ['ctx.txt'] });
      assert.deepEqual(none.files[0].lines.map((l) => l.line), [1, 5, 6, 20]);
      assert.deepEqual(none.totals, r.totals);
    });

    it('orders by Zoekt score, then repo, then path; totals cover every file', async () => {
      const r = await search({ pattern: 'needle' });
      assert.deepEqual([...r.files].sort(compareFiles), r.files);
      assert.deepEqual(r.files.slice(0, 2).map((f) => `${f.repo}/${f.path}:${f.matchCount}`), ['accounts-service/svc.go:1', 'accounts-service-v2/svc.go:1']);
      assert.equal(r.totals.matches, r.files.reduce((a, f) => a + f.matchCount, 0));
      assert.equal(r.totals.repos, 5 - 1, 'many has no needle');
      const page = applyLimits(r, { maxResults: 3, maxTokens: 10_000 });
      assert.equal(page.totals, r.totals);
      assert.equal(page.files.length, 3);
      assert.equal(page.truncated, true);
      const small = applyLimits(r, { maxResults: 500, maxTokens: 40 });
      assert.equal(small.truncated, true);
      assert.ok(small.files.length < r.files.length);
    });
  });

  describe('server state', () => {
    it('answers the same call twice the same way, and many calls at once like one at a time', async () => {
      const q: GrepQuery = { pattern: 'needle', repos: ['alpha', 'beta'] };
      const one = where(await search(q));
      assert.deepEqual(where(await search(q)), one);
      const g = new ZoektGrep({ addr: fx.addr, concurrency: 3, queue: 20 });
      try {
        const all = await Promise.all(Array.from({ length: 12 }, () => g.search(q)));
        for (const r of all) assert.deepEqual(where(r), one);
      } finally { g.close(); }
    });

    it('reports a dead server, then works again once it restarts on the same address', async () => {
      await fx.stop();
      await assert.rejects(search({ pattern: 'needle' }), (e) => e instanceof GrepError && e.code === 'zoekt_unavailable');
      await fx.start();
      const r = await search({ pattern: 'needle', repos: ['beta'] });
      assert.equal(r.totals.files, 3);
    });
  });
});

/** Repos big enough that a full regex scan takes a while: timeouts, cancellation and the gate under real load. */
describe('ZoektGrep under load on a real zoekt-webserver', { skip }, () => {
  let fx: Awaited<ReturnType<typeof zoektFixture>>;
  let grep: ZoektGrep;
  const HEAVY_REGEX = '[a-z]+[0-9]{3}z'; // no trigram to filter by: every document is scanned
  before(async () => {
    const files = (k: number) => Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.txt`, `row ${k}${i} abc123z\n` + 'lorem ipsum dolor 12 sit amet\n'.repeat(50_000)]));
    fx = await zoektFixture(Array.from({ length: 6 }, (_, k) => ({ folder: `heavy${k}`, files: files(k) })));
    grep = new ZoektGrep({ addr: fx.addr, timeoutMs: 60_000 });
  });
  after(async () => { grep?.close(); await fx?.cleanup(); });

  it('stops at the time limit and says the answer is partial', async () => {
    const full = await grep.search({ pattern: HEAVY_REGEX, regex: true });
    assert.equal(full.totals.matches, 24);
    const t0 = Date.now();
    let err: unknown;
    try { await grep.search({ pattern: HEAVY_REGEX, regex: true }, { timeoutMs: 5 }); } catch (e) { err = e; }
    const ms = Date.now() - t0;
    assert.ok(err instanceof GrepTimeoutError, `full scan took ${full.elapsedMs} ms; expected a timeout at 5 ms, got ${String(err)}`);
    assert.ok(ms < 5 + 2_000 + 1_000, `${ms} ms`);
    // Zoekt stops at its wall-time limit and still answers, well inside the
    // client's grace: the partial counts it had are reported as lower bounds.
    const p = (err as GrepTimeoutError).partialTotals;
    assert.ok(p, 'partial totals missing: the client deadline passed before Zoekt answered');
    assert.ok(p.matches <= full.totals.matches && p.files <= full.totals.files && p.repos <= full.totals.repos, JSON.stringify(p));
    assert.match((err as Error).message, /partial counts when it stopped \(more may exist\): at least \d+ matches/);
  });

  it('cancels a running search when the caller goes away, and keeps serving', async () => {
    const ctrl = new AbortController();
    const p = grep.search({ pattern: HEAVY_REGEX, regex: true }, { signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 5);
    await assert.rejects(p, (e) => e instanceof GrepError && e.code === 'aborted');
    assert.equal((await grep.search({ pattern: 'abc123z', repos: ['heavy0'] })).totals.matches, 4);
  });

  it('queues beyond the limit, answers busy beyond the queue, and every admitted search is exact', async () => {
    const g = new ZoektGrep({ addr: fx.addr, concurrency: 2, queue: 2, timeoutMs: 60_000 });
    try {
      const calls = Array.from({ length: 6 }, () => g.search({ pattern: HEAVY_REGEX, regex: true }).then((r) => r.totals.matches, (e) => e));
      await new Promise((r) => setImmediate(r));
      assert.equal(g.gate.running, 2);
      assert.equal(g.gate.waiting, 2);
      const out = await Promise.all(calls);
      assert.deepEqual(out.slice(0, 4), [24, 24, 24, 24]);
      assert.ok(out.slice(4).every((e) => e instanceof GrepError && e.code === 'busy'), String(out.slice(4)));
    } finally { g.close(); }
  });
});
