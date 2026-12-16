/**
 * Properties of grep answers on random repos and random queries, against a
 * real zoekt-webserver. The seed is printed in every failure message; set
 * PROPERTY_SEED=<n> to replay a run. Skipped without the Zoekt binaries.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ZoektGrep, applyLimits, escapeRe2, type GrepQuery, type GrepResult } from '../zoekt/index.js';
import { ZOEKT_SKIP_REASON, propertySeed, rng, zoektFixture } from './_zoekt.js';

const SEED = propertySeed();
const rand = rng(SEED);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
const subset = <T>(xs: readonly T[], p = 0.4): T[] => xs.filter(() => rand() < p);

// ASCII only, so a literal and its escaped regex fold case the same way.
const WORDS = ['foo', 'Foo', 'FOO', 'bar', 'Bar', 'baz', 'qux', 'x(y)', 'a.b', '[z]', '$v', '-q', 'a\\b', '"s"', 'foo_bar', 'fooBar', 'b4r', '10', 'end;', 'tab\tx'];
const PATHS = ['src/a.go', 'src/b.ts', 'src/sub/c.go', 'lib/d.js', 'e.md', 'docs/f.txt', 'g.py', 'src/h.tsx', 'README.md'];
const REPOS = ['p0', 'p1', 'p2', 'p3'];
const GLOBS = ['src/', '**/*.go', '*.md', 'lib/**', 'src/sub/', '**/*.{ts,tsx}', 'docs/*.txt'];
const LANGS = ['Go', 'TypeScript', 'Markdown', 'Python', 'JavaScript', 'TSX', 'Text'];
const REGEXES = ['fo+', 'ba[rz]', '\\w+\\(', 'a.b', '^foo', 'end;$', 'b[0-9]r', '(foo|qux) bar', 'x\\(y\\)', '\\$v'];

const repoFiles = () => Object.fromEntries(PATHS.filter(() => rand() < 0.8).map((p) => {
  const n = 3 + Math.floor(rand() * 25);
  const lines = Array.from({ length: n }, () => Array.from({ length: 1 + Math.floor(rand() * 6) }, () => pick(WORDS)).join(' '));
  return [p, lines.join('\n') + '\n'];
}));
const FIXTURE = REPOS.map((folder) => ({ folder, files: repoFiles() }));

function randomQuery(): GrepQuery {
  let pattern: string;
  let regex = false;
  if (rand() < 0.3) { pattern = pick(REGEXES); regex = true; } else {
    const files = pick(FIXTURE).files;
    const keys = Object.keys(files);
    const text = keys.length ? String(files[pick(keys)]).split('\n')[0] : 'foo';
    const a = Math.floor(rand() * text.length);
    pattern = text.slice(a, a + 1 + Math.floor(rand() * 12)) || 'foo';
  }
  const q: GrepQuery = { pattern, regex, caseSensitive: rand() < 0.4 };
  if (rand() < 0.5) q.repos = subset(REPOS, 0.5);
  if (rand() < 0.3) q.paths = subset(GLOBS, 0.3);
  if (rand() < 0.3) q.languages = subset(LANGS, 0.4);
  if (q.paths && !q.paths.length) delete q.paths;
  if (q.languages && !q.languages.length) delete q.languages;
  return q;
}

const key = (f: { repo: string; path: string }) => `${f.repo}/${f.path}`;
const sig = (r: GrepResult) => new Map(r.files.map((f) => [key(f), `${f.matchCount}:${f.matchLines.join(',')}`]));
const sameAnswer = (a: GrepResult, b: GrepResult) => JSON.stringify([a.totals, [...sig(a)]]) === JSON.stringify([b.totals, [...sig(b)]]);

describe(`grep properties on random repos and queries (seed ${SEED})`, { skip: ZOEKT_SKIP_REASON }, () => {
  let fx: Awaited<ReturnType<typeof zoektFixture>>;
  let grep: ZoektGrep;
  const queries: GrepQuery[] = [];
  before(async () => {
    fx = await zoektFixture(FIXTURE);
    grep = new ZoektGrep({ addr: fx.addr, timeoutMs: 30_000 });
    for (let i = 0; i < 80; i++) queries.push(randomQuery());
  });
  after(async () => { grep?.close(); await fx?.cleanup(); });
  const at = (q: GrepQuery) => `seed ${SEED}, query ${JSON.stringify(q)}`;

  it('totals do not depend on maxResults, maxTokens or contextLines; the same call twice gives the same answer', async () => {
    let withMatches = 0;
    for (const q of queries) {
      const a = await grep.search(q);
      if (a.totals.matches > 0) withMatches++;
      const b = await grep.search({ ...q, contextLines: 1 + Math.floor(rand() * 5) });
      assert.ok(sameAnswer(a, b), at(q));
      assert.ok(sameAnswer(a, await grep.search(q)), at(q));
      assert.deepEqual(a.files.map((f) => f.lines), (await grep.search(q)).files.map((f) => f.lines), at(q));
      const page = applyLimits(b, { maxResults: 1 + Math.floor(rand() * 10), maxTokens: 1 + Math.floor(rand() * 500) });
      assert.equal(page.totals, b.totals, at(q));
      assert.deepEqual(page.totals, a.totals, at(q));
    }
    // Guard against a vacuous run: most random queries must find something.
    assert.ok(withMatches >= queries.length / 4, `seed ${SEED}: only ${withMatches} of ${queries.length} queries matched`);
  });

  it('searching repos separately and adding up equals searching them together', async () => {
    for (const q of queries) {
      const repos = q.repos?.length ? q.repos : REPOS;
      const together = await grep.search(q);
      const parts = await Promise.all(repos.map((r) => grep.search({ ...q, repos: [r] })));
      assert.equal(parts.reduce((s, p) => s + p.totals.matches, 0), together.totals.matches, at(q));
      assert.equal(parts.reduce((s, p) => s + p.totals.files, 0), together.totals.files, at(q));
      const merged = new Map(parts.flatMap((p) => [...sig(p)]));
      assert.deepEqual(merged, sig(together), at(q));
    }
  });

  it('a case-insensitive search returns everything the case-sensitive one does', async () => {
    for (const q of queries) {
      const cs = sig(await grep.search({ ...q, caseSensitive: true }));
      const ci = await grep.search({ ...q, caseSensitive: false });
      const ciFiles = new Map(ci.files.map((f) => [key(f), f]));
      for (const [k, v] of cs) {
        const f = ciFiles.get(k);
        assert.ok(f, `${at(q)}: ${k} missing case-insensitively`);
        const [count, lines] = v.split(':');
        const ciLines = new Set(f!.matchLines);
        for (const l of lines.split(',').filter(Boolean)) assert.ok(ciLines.has(Number(l)), `${at(q)}: ${k} line ${l}`);
        if (!q.regex) assert.ok(f!.matchCount >= Number(count), `${at(q)}: ${k} count`);
      }
    }
  });

  it('a literal equals a regex of its escaped text', async () => {
    for (const q of queries.filter((x) => !x.regex)) {
      const lit = await grep.search(q);
      const re = await grep.search({ ...q, pattern: escapeRe2(q.pattern), regex: true });
      assert.ok(sameAnswer(lit, re), at(q));
    }
  });

  it('adding a filter never adds results', async () => {
    for (const q of queries) {
      const base = { pattern: q.pattern, regex: q.regex, caseSensitive: q.caseSensitive };
      const all = sig(await grep.search(base));
      const filters: Array<Partial<GrepQuery>> = [{ repos: subset(REPOS, 0.5) }, { paths: [pick(GLOBS)] }, { languages: [pick(LANGS)] }, { repos: q.repos, paths: q.paths, languages: q.languages }];
      for (const extra of filters) {
        const fq = { ...base, ...extra };
        const some = sig(await grep.search(fq));
        for (const [k, v] of some) assert.equal(all.get(k), v, `${at(fq)}: ${k}`);
      }
    }
  });
});
