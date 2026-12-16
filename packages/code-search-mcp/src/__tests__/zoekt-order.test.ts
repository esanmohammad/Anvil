/**
 * The order of grep answers' files: Zoekt's score for the query, highest
 * first, then repo, then path. And the before/after property
 * of that change: for random queries on fixture indexes built from fixed
 * seeds, each answer's file set, per-file match counts, match lines, lines
 * and totals equal those recorded before it (zoekt-order-golden.json); only
 * the order of the files may differ. ZOEKT_ORDER_GOLDEN=write records them
 * (run on the commit before the change). Skipped without the Zoekt binaries.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ZoektGrep, applyLimits, compareFiles, type GrepFile, type GrepQuery, type GrepResult } from '../zoekt/index.js';
import { ZOEKT_SKIP_REASON, rng, zoektFixture } from './_zoekt.js';

const key = (f: { repo: string; path: string }) => `${f.repo}/${f.path}`;
const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** The order before the change: match count descending, then repo, then path. */
const countOrder = (a: GrepFile, b: GrepFile) => b.matchCount - a.matchCount || byStr(a.repo, b.repo) || byStr(a.path, b.path);

describe('files in Zoekt score order', { skip: ZOEKT_SKIP_REASON }, () => {
  let fx: Awaited<ReturnType<typeof zoektFixture>>;
  let grep: ZoektGrep;
  before(async () => {
    fx = await zoektFixture([
      // cnt.txt: 3 matches inside words (a partial word match each); word.txt: 1 whole-word match, which Zoekt scores higher.
      { folder: 'r1', files: { 'cnt.txt': 'needlex needlex needlex\n', 'word.txt': 'a needle b\n' } },
      // Two one-file repos with the same file: the same score, so repo then path decide.
      { folder: 'r3', files: { 'same.txt': 'a needle b\n' } },
      { folder: 'r2', files: { 'same.txt': 'a needle b\n' } },
    ]);
    grep = new ZoektGrep({ addr: fx.addr, timeoutMs: 30_000 });
  });
  after(async () => { grep?.close(); await fx?.cleanup(); });

  it('a file with fewer matches but a higher score comes first; the counts and totals are unchanged', async () => {
    const r = await grep.search({ pattern: 'needle', repos: ['r1'] });
    assert.deepEqual(r.files.map((f) => `${key(f)}:${f.matchCount}`), ['r1/word.txt:1', 'r1/cnt.txt:3']);
    assert.ok(r.files[0].score > r.files[1].score, `scores ${r.files.map((f) => f.score)}`);
    assert.deepEqual(r.totals, { matches: 4, files: 2, repos: 1 });
  });

  it('cut by maxResults, the top-scored files are shown and the totals cover every file', async () => {
    const r = await grep.search({ pattern: 'needle', repos: ['r1'] }, { maxFiles: 1 });
    const page = applyLimits(r, { maxResults: 1, maxTokens: 10_000, mode: 'files' });
    assert.deepEqual(page.files.map((s) => key(s.file)), ['r1/word.txt']);
    assert.deepEqual(page.totals, { matches: 4, files: 2, repos: 1 });
    assert.equal(page.filesOmitted, 1);
  });

  it('ties break by repo, then path; the order is score, repo, path; the same with context lines', async () => {
    const r = await grep.search({ pattern: 'needle' });
    assert.deepEqual([...r.files].sort(compareFiles), r.files);
    for (let i = 1; i < r.files.length; i++) {
      const [a, b] = [r.files[i - 1], r.files[i]];
      assert.ok(a.score > b.score || (a.score === b.score && (a.repo < b.repo || (a.repo === b.repo && a.path < b.path))), `${key(a)} before ${key(b)}`);
    }
    const i2 = r.files.findIndex((f) => f.repo === 'r2');
    assert.equal(r.files[i2].score, r.files[i2 + 1].score);
    assert.deepEqual([key(r.files[i2]), key(r.files[i2 + 1])], ['r2/same.txt', 'r3/same.txt']);
    const ctx = await grep.search({ pattern: 'needle', contextLines: 3 }, { maxFiles: 2 });
    assert.deepEqual(ctx.files.map(key), r.files.map(key));
  });
});

// ------------------------------------------------- before/after property --

const GOLDEN = fileURLToPath(new URL('../../src/__tests__/zoekt-order-golden.json', import.meta.url));
const WRITE = process.env.ZOEKT_ORDER_GOLDEN === 'write';
const SEEDS = [1101, 2202];
const QUERIES = 80;

// ASCII only; the same vocabulary as zoekt-properties.test.ts.
const WORDS = ['foo', 'Foo', 'FOO', 'bar', 'Bar', 'baz', 'qux', 'x(y)', 'a.b', '[z]', '$v', '-q', 'foo_bar', 'fooBar', 'b4r', '10', 'end;', 'tab\tx', 'foox', 'xfoo'];
const PATHS = ['src/a.go', 'src/b.ts', 'src/sub/c.go', 'lib/d.js', 'e.md', 'docs/f.txt', 'g.py', 'src/h.tsx', 'README.md', 'src/i.txt'];
const REPOS = ['p0', 'p1', 'p2', 'p3'];
const GLOBS = ['src/', '**/*.go', '*.md', 'lib/**', 'src/sub/', '**/*.{ts,tsx}', 'docs/*.txt'];
const LANGS = ['Go', 'TypeScript', 'Markdown', 'Python', 'JavaScript', 'TSX', 'Text'];
const REGEXES = ['fo+', 'ba[rz]', '\\w+\\(', 'a.b', '^foo', 'end;$', 'b[0-9]r', '(foo|qux) bar', 'x\\(y\\)', '\\$v', 'foo\\w*'];

function scenario(seed: number) {
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const subset = <T>(xs: readonly T[], p: number): T[] => xs.filter(() => rand() < p);
  const fixture = REPOS.map((folder) => ({
    folder,
    files: Object.fromEntries(PATHS.filter(() => rand() < 0.8).map((p) => {
      const n = 3 + Math.floor(rand() * 25);
      return [p, Array.from({ length: n }, () => Array.from({ length: 1 + Math.floor(rand() * 6) }, () => pick(WORDS)).join(' ')).join('\n') + '\n'];
    })),
  }));
  const queries = Array.from({ length: QUERIES }, () => {
    let pattern: string;
    let regex = false;
    if (rand() < 0.3) { pattern = pick(REGEXES); regex = true; } else pattern = pick(WORDS);
    const q: GrepQuery = { pattern, regex, caseSensitive: rand() < 0.4 };
    if (rand() < 0.4) q.repos = subset(REPOS, 0.6);
    if (rand() < 0.25) q.paths = subset(GLOBS, 0.3);
    if (rand() < 0.25) q.languages = subset(LANGS, 0.4);
    if (q.repos && !q.repos.length) delete q.repos;
    if (q.paths && !q.paths.length) delete q.paths;
    if (q.languages && !q.languages.length) delete q.languages;
    const variant = { contextLines: 1 + Math.floor(rand() * 5), maxFiles: 1 + Math.floor(rand() * 10) };
    return { q, variant };
  });
  return { fixture, queries };
}

/** Everything of an answer but the order of its files, as a hash. */
function answerHash(r: GrepResult): string {
  const files = r.files.map((f) => [key(f), f.matchCount, f.matchLines, f.lines.map((l) => [l.line, l.match, l.cut, l.text])] as const)
    .sort((a, b) => byStr(a[0], b[0]));
  return createHash('sha256').update(JSON.stringify([r.totals, r.capped, !!r.replyLimited, files])).digest('hex');
}

type GoldenEntry = { q: GrepQuery; variant: { contextLines: number; maxFiles: number }; plain: string; varied: string };

describe('before/after the order change: the same answers but for the order of the files', { skip: ZOEKT_SKIP_REASON }, () => {
  const golden: Record<string, GoldenEntry[]> = WRITE ? {} : JSON.parse(readFileSync(GOLDEN, 'utf8'));
  let reordered = 0;
  let withFiles = 0;
  for (const seed of SEEDS) {
    it(`seed ${seed}: ${QUERIES} random queries, plain and with context lines and maxFiles`, async () => {
      const { fixture, queries } = scenario(seed);
      const fx = await zoektFixture(fixture);
      const grep = new ZoektGrep({ addr: fx.addr, timeoutMs: 30_000 });
      try {
        const out: GoldenEntry[] = [];
        for (const [i, { q, variant }] of queries.entries()) {
          const plain = await grep.search(q);
          const varied = await grep.search({ ...q, contextLines: variant.contextLines }, { maxFiles: variant.maxFiles });
          const at = `seed ${seed}, query ${i} ${JSON.stringify(q)} ${JSON.stringify(variant)}`;
          // Both modes (no context lines in "files", some in "lines") give the same order.
          assert.deepEqual(varied.files.map(key), plain.files.map(key), at);
          assert.deepEqual([...plain.files].sort(compareFiles).map(key), plain.files.map(key), at);
          const entry = { q, variant, plain: answerHash(plain), varied: answerHash(varied) };
          out.push(entry);
          if (!WRITE) {
            const g = golden[seed][i];
            assert.deepEqual([g.q, g.variant], [q, variant], `${at}: the generator changed`);
            assert.equal(entry.plain, g.plain, `${at}: the answer changed beyond the order`);
            assert.equal(entry.varied, g.varied, `${at}: the answer with context lines and maxFiles changed beyond the order`);
          }
          if (plain.files.length > 1) withFiles++;
          if (plain.files.map(key).join('\n') !== [...plain.files].sort(countOrder).map(key).join('\n')) reordered++;
        }
        if (WRITE) golden[seed] = out;
      } finally {
        grep.close();
        await fx.cleanup();
      }
    });
  }
  it('not vacuous: many answers have several files, and the new order differs from the count order for some', () => {
    if (WRITE) { writeFileSync(GOLDEN, JSON.stringify(golden, null, 1) + '\n'); return; }
    assert.ok(withFiles >= SEEDS.length * QUERIES / 4, `only ${withFiles} answers with several files`);
    assert.ok(reordered > 0, 'no answer is ordered differently from the match count order');
  });
});
