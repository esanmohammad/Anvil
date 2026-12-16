/**
 * Translation of grep_code arguments to a structured Zoekt query, without a
 * server: atoms, defaults, typed input errors, globs and language names.
 * What the atoms match is tested against a real zoekt-webserver in
 * zoekt-live.test.ts.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GrepError, InvalidPathGlobError, NOT_INDEXED_PLACEHOLDER, UnknownLanguageError,
  escapeRe2, globToRegex, resolveLanguage, resolveLanguages, scopeQuery, suggestLanguages, translateQuery,
} from '../zoekt/index.js';
import { ZOEKT_LANGUAGE_ALIASES } from '../zoekt/languages-data.js';
import type { ZoektQ } from '../zoekt/proto.js';
import { propertySeed, rng } from './_zoekt.js';

const atoms = (q: ZoektQ) => (q as { and: ZoektQ[] }).and;

describe('translateQuery', () => {
  it('sends a literal as a Substring, exactly as given, whatever it contains', () => {
    for (const pattern of ['-v', '--help', ' ', '\t', 'say "hi"', "it's", 'a\\b', '\\(', '$HOME', '`cmd`', 'a\nb', 'foo(', '.*', '[a-z]+', '(?i)x', 'é ü 日本', 'x'.repeat(1500)]) {
      const t = translateQuery({ pattern });
      assert.deepEqual(atoms(t.query)[0], { substring: { pattern, caseSensitive: false, content: true } }, JSON.stringify(pattern));
    }
  });

  it('sends a regex as a Regexp, unchanged, with the case flag', () => {
    const t = translateQuery({ pattern: 'func \\(\\w+ \\*?\\w+\\) ServeHTTP\\(', regex: true, caseSensitive: true });
    assert.deepEqual(atoms(t.query)[0], { regexp: { regexp: 'func \\(\\w+ \\*?\\w+\\) ServeHTTP\\(', caseSensitive: true, content: true } });
  });

  it('always ANDs branch HEAD and NOT a skipped-file placeholder', () => {
    const a = atoms(translateQuery({ pattern: 'x' }).query);
    assert.deepEqual(a.slice(-2), [
      { branch: { pattern: 'HEAD', exact: true } },
      { not: { regexp: { regexp: NOT_INDEXED_PLACEHOLDER, caseSensitive: true, content: true } } },
    ]);
    assert.equal(NOT_INDEXED_PLACEHOLDER, '\\ANOT-INDEXED: (?:exceeds the maximum size limit|contains too few trigrams|contains binary content|contains too many trigrams|object missing from repository|unknown skip reason)\\z');
  });

  it('rejects an empty pattern and bad contextLines with typed errors', () => {
    assert.throws(() => translateQuery({ pattern: '' }), (e) => e instanceof GrepError && e.code === 'empty_pattern');
    for (const contextLines of [-1, 6, 1.5, NaN]) {
      assert.throws(() => translateQuery({ pattern: 'x', contextLines }), (e) => e instanceof GrepError && e.code === 'invalid_argument');
    }
    for (const contextLines of [0, 5]) assert.equal(translateQuery({ pattern: 'x', contextLines }).contextLines, contextLines);
  });

  it('rejects a non-string entry in repos, paths or languages with a GrepError, not a TypeError', () => {
    for (const key of ['repos', 'paths', 'languages'] as const) {
      for (const bad of [[null], [1], [['go']], [{}], 'go']) {
        assert.throws(() => translateQuery({ pattern: 'x', [key]: bad } as never), (e) => e instanceof GrepError && e.code === 'invalid_argument' && e.message === `${key} must be an array of strings`, `${key} ${JSON.stringify(bad)}`);
      }
    }
  });

  it('turns languages into an OR of the names Zoekt stores; unknown ones are listed, all unknown is an error', () => {
    const t = translateQuery({ pattern: 'x', languages: ['golang', 'GO', 'JSX', 'typescript'] });
    assert.deepEqual(atoms(t.query)[1], { or: [{ language: 'Go' }, { language: 'TypeScript' }] });
    assert.deepEqual(t.languages, ['Go', 'TypeScript']);
    assert.equal(t.unknownLanguages.length, 1);
    assert.equal(t.unknownLanguages[0].value, 'JSX');
    assert.ok(t.unknownLanguages[0].suggestions.includes('JavaScript'));
    assert.throws(() => translateQuery({ pattern: 'x', languages: ['nosuchlang', 'JSX'] }), (e) => e instanceof UnknownLanguageError && e.code === 'unknown_language' && e.unknown.length === 2);
    assert.deepEqual(atoms(translateQuery({ pattern: 'x', languages: ['go'] }).query)[1], { language: 'Go' });
  });

  it('turns paths into file-name regexes with the case rule of the search; a root glob drops the filter', () => {
    const t = translateQuery({ pattern: 'x', paths: ['internal/', '**/*.ts'], caseSensitive: true });
    assert.deepEqual(atoms(t.query)[1], { or: [
      { regexp: { regexp: globToRegex('internal/').regex, caseSensitive: true, fileName: true } },
      { regexp: { regexp: globToRegex('**/*.ts').regex, caseSensitive: true, fileName: true } },
    ] });
    assert.equal(atoms(translateQuery({ pattern: 'x', paths: ['src/', '/'] }).query).length, 3, 'content, branch, not');
    assert.throws(() => translateQuery({ pattern: 'x', paths: ['['] }), (e) => e instanceof InvalidPathGlobError && e.code === 'invalid_path_glob');
  });

  it('scopes to the given Zoekt repo names, sorted, or to every repo', () => {
    const t = translateQuery({ pattern: 'x' });
    assert.equal(scopeQuery(t, null), t.query);
    assert.deepEqual(atoms(scopeQuery(t, ['b', 'a'])).at(-1), { repoSet: ['a', 'b'] });
  });
});

describe('globToRegex', () => {
  it('anchors the whole path and adds the directory rule', () => {
    assert.equal(globToRegex('internal/').regex, '\\A(?:internal)/(?s:.)*\\z');
    assert.equal(globToRegex('internal').regex, '\\A(?:internal)(?:/(?s:.)*)?\\z');
    assert.equal(globToRegex('./src/*.ts').regex, '\\A(?:src/[^/]*\\.ts)(?:/(?s:.)*)?\\z');
    assert.equal(globToRegex('**/a?.{js,jsx}').regex, '\\A(?:(?:(?s:.)*/)?a[^/]\\.(?:js|jsx))(?:/(?s:.)*)?\\z');
    assert.equal(globToRegex('app/\\[id\\]/[!.]*').regex, '\\A(?:app/\\[id\\]/[^/\\.][^/]*)(?:/(?s:.)*)?\\z');
  });

  it('reads "/", "./" and "." as the repo root', () => {
    for (const g of ['/', './', '.', '//']) assert.deepEqual(globToRegex(g), { all: true, regex: '' }, g);
  });

  it('rejects what it cannot parse', () => {
    for (const g of ['', '[abc', 'a{b,c', '[z-a]']) assert.throws(() => globToRegex(g), InvalidPathGlobError, JSON.stringify(g));
  });

  it('never lets a set match "/"', () => {
    assert.equal(globToRegex('[/]').regex, '\\A(?:[^\\x00-\\x{10FFFF}])(?:/(?s:.)*)?\\z');
    assert.equal(globToRegex('[+-0]').regex, '\\A(?:[\\+-\\.0])(?:/(?s:.)*)?\\z');
  });
});

describe('escapeRe2', () => {
  it('makes any text match itself literally (checked with JS RegExp, which reads these escapes the same way)', () => {
    const seed = propertySeed();
    const rand = rng(seed);
    const alphabet = 'ab\\.+*?()|[]{}^$-/ "\'`#\n\té日';
    for (let n = 0; n < 500; n++) {
      let s = '';
      const len = Math.floor(rand() * 12);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
      const re = new RegExp(`^${escapeRe2(s)}$`);
      assert.ok(re.test(s), `seed ${seed}: ${JSON.stringify(s)} -> ${escapeRe2(s)}`);
    }
  });
});

describe('language names', () => {
  it('resolves names and aliases case-insensitively to what Zoekt stores', () => {
    const cases: Record<string, string> = {
      golang: 'Go', Go: 'Go', GO: 'Go', 'Go Module': 'Go Module', go_module: 'Go Module', 'go checksums': 'Go Checksums',
      js: 'JavaScript', node: 'JavaScript', ts: 'TypeScript', tsx: 'TSX', yml: 'YAML', bash: 'Shell', sh: 'Shell',
      'c++': 'C++', cpp: 'C++', terraform: 'HCL', proto: 'Protocol Buffer', PLpgSQL: 'PLpgSQL', codeowners: 'CODEOWNERS',
      'Ignore List': 'Ignore List', dockerfile: 'Dockerfile', md: 'Markdown', apex: 'Apex', ' python ': 'Python',
      py: 'Python', kt: 'Kotlin', cs: 'C#', tf: 'HCL',
    };
    for (const [v, want] of Object.entries(cases)) assert.equal(resolveLanguage(v), want, v);
    for (const v of ['JSX', 'nosuchlang', '']) assert.equal(resolveLanguage(v), null, v);
  });

  it('knows only its own table: Object.prototype member names are unknown languages, not silent empty answers', () => {
    for (const v of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__']) {
      assert.equal(resolveLanguage(v), null, v);
      assert.throws(() => translateQuery({ pattern: 'x', languages: [v] }), (e) => e instanceof UnknownLanguageError && e.unknown[0].value === v, v);
    }
    assert.deepEqual(translateQuery({ pattern: 'x', languages: ['__proto__', 'go'] }).unknownLanguages.map((u) => u.value), ['__proto__']);
  });

  it('maps every extra shorthand to a name Zoekt stores', () => {
    const stored = new Set(Object.values(ZOEKT_LANGUAGE_ALIASES));
    for (const v of ['py', 'kt', 'cs', 'tf']) assert.ok(stored.has(resolveLanguage(v)!), v);
    assert.ok(Object.keys(ZOEKT_LANGUAGE_ALIASES).length > 1000);
  });

  it('suggests close names for an unknown value', () => {
    assert.ok(suggestLanguages('golan').includes('Go'));
    assert.ok(suggestLanguages('typescirpt').includes('TypeScript'));
    assert.ok(suggestLanguages('JSX').includes('JavaScript'));
    assert.deepEqual(suggestLanguages('qqqqqqqqqqqq'), []);
    assert.ok(suggestLanguages('golan').length <= 5);
  });

  it('dedupes names and keeps the first-seen order', () => {
    assert.deepEqual(resolveLanguages(['ts', 'TypeScript', 'golang', 'go']).names, ['TypeScript', 'Go']);
  });
});
