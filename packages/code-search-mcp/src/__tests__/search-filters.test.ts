/**
 * languages and paths on search_code, search_semantic and search_exact: the
 * predicate builder, then the tools on a real LanceDB fixture (BM25 needs no
 * embedder), the permalink line under each result, and the listed schema.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VectorStore, invalidateRetriever, resetLlmConfig, resolveStorage, type CodeChunk } from '@esankhan3/anvil-knowledge-core';

import { buildSearchFilter, type SearchFilter } from '../tools/search-filters.js';
import { handleSearchTool, registerSearchTools, staleNotes } from '../tools/search.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const PROJECT = 'filters';
const INDEXED_SHA = 'a'.repeat(40);
let tmp = '';
let head = '';

const ENV_KEYS = [
  'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_OLLAMA_HOST', 'CODE_SEARCH_EMBEDDING_DIMENSIONS',
  'CODE_SEARCH_RERANKER_PROVIDER', 'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE', 'CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR',
];
const stash: Record<string, string | undefined> = {};

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: null, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const text = (r: any): string => r?.content?.[0]?.text ?? '';
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf-8' }).trim();

/** [repo, filePath, language] of every chunk in the fixture; all hold the word `zzmarker`. */
const FILES: Array<[string, string, string]> = [
  ['app', 'svc/main.go', 'go'],
  ['app', 'internal/a.ts', 'typescript'],
  ['app', 'web/app.tsx', 'typescript'],
  ['app', 'web/legacy.js', 'javascript'],
  ['app', 'Dockerfile', 'unknown'],
  ['app', 'web/Dockerfile', 'unknown'],
  ['app', 'build/Dockerfile.dev', 'unknown'],
  ['app', 'ci/Jenkinsfile', 'unknown'],
  ['app', 'Makefile', 'unknown'],
  ['app', "it's/x.go", 'go'],
  ['app', 'a*b/star.go', 'go'],
  ['app', 'line\nbreak/n.go', 'go'],
  ['app', 'Notes/CASE.go', 'go'],
  ['plain', 'main.go', 'go'],
  ['plain', 'internal/b.ts', 'typescript'],
];

function chunk(i: number, repo: string, filePath: string, language: string): CodeChunk & { embedding: number[] } {
  const content = `zzmarker ${i} in ${filePath}`;
  return {
    id: `c${i}`, filePath, repoName: repo, project: PROJECT, startLine: 1, endLine: 3, content, contextPrefix: '',
    contextualizedContent: content, language, entityType: 'function', entityName: `fn${i}`, tokens: 10, imports: [], exports: [],
    embedding: [1, 0, 0, 0],
  };
}

before(async () => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), 'cs-filters-'));
  process.env.CODE_SEARCH_DATA_DIR = tmp;
  process.env.CODE_SEARCH_EMBEDDING_PROVIDER = 'ollama';
  process.env.CODE_SEARCH_OLLAMA_HOST = 'http://127.0.0.1:47361';
  process.env.CODE_SEARCH_EMBEDDING_DIMENSIONS = '4';
  process.env.CODE_SEARCH_RERANKER_PROVIDER = 'none';
  process.env.ANVIL_LLM_MODE = 'none';
  process.env.CODE_SEARCH_LLM_MODE = 'none';
  delete process.env.CODE_SEARCH_FILE_TOOLS;
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  resetServerConfig();
  resetLlmConfig();

  // Clones: `app` has a GitHub origin and a commit, `plain` has no origin.
  const sources = join(tmp, 'sources');
  for (const [name, origin] of [['app', 'https://github.com/acme/app.git'], ['plain', null]] as const) {
    const dir = join(sources, name);
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    if (origin) git(dir, 'remote', 'add', 'origin', origin);
    writeFileSync(join(dir, 'f.txt'), 'x');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'one');
    if (name === 'app') head = git(dir, 'rev-parse', 'HEAD');
  }
  process.env.CODE_SEARCH_SOURCES_DIR = sources;

  mkdirSync(join(tmp, PROJECT), { recursive: true });
  const store = new VectorStore(join(tmp, PROJECT, 'lancedb'));
  await store.init();
  await store.upsertChunks(FILES.map(([repo, path, lang], i) => chunk(i, repo, path, lang)));
  await store.ensureFtsIndex();
  await resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs.putJson('app/index_meta.json', { lastIndexedSha: INDEXED_SHA, embeddingProvider: 'ollama' });
});

after(async () => {
  await invalidateRetriever();
  rmSync(tmp, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
  resetServerConfig();
  resetLlmConfig();
  clearRepoIdentityCache();
});

/** The `repo/path` of each result heading, sorted. */
async function found(args: Record<string, unknown>, tool = 'search_exact'): Promise<string[]> {
  const t = text(await handleSearchTool(tool, { query: 'zzmarker', maxResults: 50, ...args }, ctx()));
  return [...t.matchAll(/^### \d+\. ([\s\S]+?):\d+ \(score/gm)].map((m) => m[1]).sort();
}
const files = (...names: string[]): string[] => names.sort();
const ok = (f: SearchFilter): { where?: string; notes: string[]; label: string } => {
  assert.ok(!('error' in f) && !('empty' in f), JSON.stringify(f));
  return f as { where?: string; notes: string[]; label: string };
};

describe('buildSearchFilter', () => {
  it('maps aliases to the same predicates', () => {
    const where = (v: string) => ok(buildSearchFilter([v])).where;
    assert.equal(where('go'), where('golang'));
    assert.equal(where('Go'), "(language = 'go')");
    assert.equal(where('ts'), "((language = 'typescript' AND filePath NOT LIKE '%.tsx'))");
    assert.equal(where('tsx'), "((language = 'typescript' AND filePath LIKE '%.tsx'))");
    assert.equal(where('yml'), "(language = 'yaml')");
  });

  it('C#, Ruby and Kotlin are indexed, by every alias', () => {
    const where = (v: string) => ok(buildSearchFilter([v])).where;
    for (const v of ['C#', 'cs', 'csharp']) assert.equal(where(v), "(language = 'csharp')", v);
    for (const v of ['Ruby', 'rb', 'rake']) assert.equal(where(v), "(language = 'ruby')", v);
    for (const v of ['Kotlin', 'kt']) assert.equal(where(v), "(language = 'kotlin')", v);
    for (const v of ['Gradle Kotlin DSL', 'gradle_kotlin_dsl']) assert.equal(where(v), "((language = 'kotlin' AND filePath LIKE '%.gradle.kts'))", v);
  });

  it('ORs languages, ANDs paths, and labels both', () => {
    const f = ok(buildSearchFilter(['Go', 'tsx'], ['internal/', '**/*.ts']));
    assert.match(f.where!, /^\(language = 'go' OR \(language = 'typescript' AND filePath LIKE '%\.tsx'\)\) AND \(regexp_like\(filePath, '\(\?i\)\(\?:/);
    assert.equal(f.label, 'languages: Go, TSX; paths: "internal/", "**/*.ts"');
    assert.deepEqual(f.notes, []);
  });

  it('unknown values only is an error with suggestions', () => {
    const f = buildSearchFilter(['Gooo']);
    assert.ok('error' in f);
    assert.match(f.error, /^Unknown language: "Gooo" \(did you mean/);
  });

  it('unknown plus known: a note, and the known ones are searched', () => {
    const f = ok(buildSearchFilter(['Go', 'Gooo']));
    assert.equal(f.where, "(language = 'go')");
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0], /^Note: Unknown language: "Gooo".*: ignored; searched Go\.$/);
  });

  it('cuts long unknown values and shows 5', () => {
    const f = ok(buildSearchFilter(['Go', ...Array.from({ length: 7 }, (_, i) => `q${i}`.padEnd(100, 'x'))]));
    assert.match(f.notes[0], /\(and 2 more\): ignored; searched Go\.$/);
    assert.doesNotMatch(f.notes[0], /x{61}/);
  });

  it('known but not indexed: the empty message, with grep_code named only when the file tools are on', () => {
    delete process.env.CODE_SEARCH_FILE_TOOLS;
    const f = buildSearchFilter(['Lua', 'Perl'], undefined, 'zz');
    assert.ok('empty' in f);
    assert.equal(f.empty, 'No results for "zz": the search index holds no Lua, Perl files (it holds Go, TypeScript, TSX, JavaScript, Python, PHP, Java, Rust, C#, Ruby, Kotlin, Gradle Kotlin DSL, Shell, YAML, HCL, TOML, Dockerfile, Makefile, Groovy).');
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    try {
      assert.match((buildSearchFilter(['Perl'], undefined, 'zz') as { empty: string }).empty, / grep_code searches files of every language\.$/);
    } finally { delete process.env.CODE_SEARCH_FILE_TOOLS; }
  });

  it('known, some not indexed: a note naming both', () => {
    const f = ok(buildSearchFilter(['Go', 'Perl']));
    assert.deepEqual(f.notes, ['Note: Perl files are not in the search index; searched Go.']);
  });

  it('path globs: quote doubling, control characters, root, escapes', () => {
    const where = (p: string) => ok(buildSearchFilter(undefined, [p])).where;
    assert.equal(where("it's/"), String.raw`(regexp_like(filePath, '(?i)(?:\A(?:it''s)/(?s:.)*\z)'))`);
    assert.equal(where('.'), undefined);
    assert.equal(ok(buildSearchFilter(undefined, ['.', 'internal/'])).where, undefined, 'any "all" glob means no path condition');
    assert.match(where('a\nb')!, /a\\x\{0a\}b/);
    assert.match(where('a\x00b')!, /a\\x\{00\}b/);
    assert.match(where('a\x7fb')!, /a\\x\{7f\}b/);
    assert.match(where(String.raw`a\*b`)!, /a\\\*b/);
    assert.match(where('{a,b}/x')!, /\(\?:a\|b\)/);
    assert.equal(ok(buildSearchFilter(undefined, ['.'])).label, 'paths: "."');
  });

  it('a bad glob is an error', () => {
    const f = buildSearchFilter(undefined, ['{a']);
    assert.ok('error' in f);
    assert.match(f.error, /^Invalid path glob "\{a"/);
  });
});

describe('search tools: languages and paths on a fixture index', () => {
  it('no filter: every file', async () => {
    assert.equal((await found({})).length, FILES.length);
  });

  it('languages, by alias, for all three tools', async () => {
    assert.deepEqual(await found({ languages: 'go' }), files('app/svc/main.go', "app/it's/x.go", 'app/a*b/star.go', 'app/line\nbreak/n.go', 'app/Notes/CASE.go', 'plain/main.go'));
    assert.deepEqual(await found({ languages: ['golang'] }), await found({ languages: 'Go' }));
  });

  it('the vector modes take the same filter errors and messages (they need no embedder for those)', async () => {
    for (const tool of ['search_code', 'search_semantic']) {
      assert.match(text(await handleSearchTool(tool, { query: 'zz', languages: 'Gooo' }, ctx())), new RegExp(`^${tool}: Unknown language`));
      assert.match(text(await handleSearchTool(tool, { query: 'zz', languages: 'Perl' }, ctx())), /^No results for "zz": the search index holds no Perl files/);
    }
  });

  it('TypeScript and TSX are told apart by extension; JavaScript is its own', async () => {
    assert.deepEqual(await found({ languages: 'ts' }), files('app/internal/a.ts', 'plain/internal/b.ts'));
    assert.deepEqual(await found({ languages: 'tsx' }), ['app/web/app.tsx']);
    assert.deepEqual(await found({ languages: 'ts,tsx' }), files('app/internal/a.ts', 'app/web/app.tsx', 'plain/internal/b.ts'));
    assert.deepEqual(await found({ languages: ['JavaScript'] }), ['app/web/legacy.js']);
  });

  it('Dockerfile, Makefile and Jenkinsfile (Groovy) are found by file name, not by Dockerfile.*', async () => {
    assert.deepEqual(await found({ languages: 'Dockerfile' }), files('app/Dockerfile', 'app/web/Dockerfile'));
    assert.deepEqual(await found({ languages: 'Makefile' }), ['app/Makefile']);
    assert.deepEqual(await found({ languages: 'groovy' }), ['app/ci/Jenkinsfile']);
  });

  it('paths: directory, extension glob, braces, escapes, quotes, newlines, case', async () => {
    assert.deepEqual(await found({ paths: 'internal/' }), files('app/internal/a.ts', 'plain/internal/b.ts'));
    assert.deepEqual(await found({ paths: '**/*.tsx' }), ['app/web/app.tsx']);
    assert.deepEqual(await found({ paths: '{svc,web}/' }), files('app/svc/main.go', 'app/web/Dockerfile', 'app/web/app.tsx', 'app/web/legacy.js'));
    assert.deepEqual(await found({ paths: String.raw`a\*b/` }), ['app/a*b/star.go']);
    assert.deepEqual(await found({ paths: 'a?b/' }), ['app/a*b/star.go']);
    assert.deepEqual(await found({ paths: "it's/" }), ["app/it's/x.go"]);
    assert.deepEqual(await found({ paths: 'line\nbreak/' }), ['app/line\nbreak/n.go']);
    assert.deepEqual(await found({ paths: 'notes/case.GO' }), ['app/Notes/CASE.go']);
    assert.deepEqual(await found({ paths: ['svc/', 'Makefile'] }), files('app/svc/main.go', 'app/Makefile'));
    assert.equal((await found({ paths: '.' })).length, FILES.length);
    assert.deepEqual(await found({ paths: 'nothing-here/' }), []);
  });

  it('a path glob with NUL runs and matches nothing', async () => {
    assert.deepEqual(await found({ paths: 'a\x00b' }), []);
  });

  it('paths and languages and repos all apply', async () => {
    assert.deepEqual(await found({ languages: 'go', paths: 'svc/' }), ['app/svc/main.go']);
    assert.deepEqual(await found({ languages: 'ts', repos: 'plain' }), ['plain/internal/b.ts']);
    assert.deepEqual(await found({ paths: 'internal/', repos: ['app'] }), ['app/internal/a.ts']);
    assert.deepEqual(await found({ languages: 'go', paths: 'internal/' }), []);
  });

  it('every result of a filtered search satisfies the filter', async () => {
    for (const r of await found({ languages: 'ts', paths: 'internal/' })) assert.match(r, /\/internal\/.*\.ts$/);
  });

  it('input errors', async () => {
    assert.match(text(await handleSearchTool('search_exact', { query: 'x', languages: ' , ' }, ctx())), /search_exact: "languages" must name at least one language\./);
    assert.match(text(await handleSearchTool('search_exact', { query: 'x', languages: [] }, ctx())), /languages/);
    assert.match(text(await handleSearchTool('search_exact', { query: 'x', languages: 5 }, ctx())), /"languages" must be/);
    assert.match(text(await handleSearchTool('search_exact', { query: 'x', paths: [''] }, ctx())), /paths/);
    const bad = await handleSearchTool('search_exact', { query: 'x', languages: 'Gooo' }, ctx());
    assert.equal(bad!.isError, true);
    assert.match(text(bad), /^search_exact: Unknown language: "Gooo"/);
    const glob = await handleSearchTool('search_exact', { query: 'x', paths: '{a' }, ctx());
    assert.equal(glob!.isError, true);
    assert.match(text(glob), /^search_exact: Invalid path glob "\{a"/);
  });

  it('known but not indexed language: the empty message, not an error', async () => {
    const r = await handleSearchTool('search_exact', { query: 'zzmarker', languages: 'Perl' }, ctx());
    assert.notEqual(r!.isError, true);
    assert.match(text(r), /^No results for "zzmarker": the search index holds no Perl files \(it holds Go, /);
  });

  it('notes: after the header, and after "No results found"', async () => {
    const t = text(await handleSearchTool('search_exact', { query: 'zzmarker', languages: ['go', 'Gooo', 'Perl'], paths: 'svc/' }, ctx()));
    const lines = t.split('\n');
    assert.match(lines[0], /^Found 1 results for "zzmarker" \(\d+ tokens\):$/);
    assert.match(lines[1], /^Note: Unknown language: "Gooo".*: ignored; searched Go\.$/);
    assert.equal(lines[2], 'Note: Perl files are not in the search index; searched Go.');
    assert.equal(lines[3], '');
    assert.match(lines[4], /^### 1\. app\/svc\/main\.go:1 /);

    const none = text(await handleSearchTool('search_exact', { query: 'zzmarker', languages: ['go', 'Perl'], paths: ['nothing-here/', 'x/*.y'] }, ctx()));
    assert.equal(none, 'No results found for "zzmarker" (filters: languages: Go, Perl; paths: "nothing-here/", "x/*.y")\nNote: Perl files are not in the search index; searched Go.');
  });

  it('an unfiltered call with no match keeps the old text', async () => {
    assert.equal(text(await handleSearchTool('search_exact', { query: 'qqnothingqq' }, ctx())), 'No results found for "qqnothingqq"');
  });
});

describe('permalink line under each result', () => {
  it('a clone with a GitHub origin: the indexed commit when known, else the clone HEAD; none without an origin', async () => {
    const t = text(await handleSearchTool('search_exact', { query: 'zzmarker', maxResults: 50, paths: ['svc/', 'internal/', 'main.go'] }, ctx()));
    const blocks = t.split(/\n\n(?=### )/).map((b) => b.split('\n'));
    const byHeading = (re: RegExp) => blocks.find((b) => re.test(b[0]))!;
    assert.equal(byHeading(/ app\/svc\/main\.go:1 /)[1], `https://github.com/acme/app/blob/${INDEXED_SHA}/svc/main.go#L1-L3`);
    assert.equal(byHeading(/ app\/internal\/a\.ts:1 /)[1], `https://github.com/acme/app/blob/${INDEXED_SHA}/internal/a.ts#L1-L3`);
    for (const re of [/ plain\/main\.go:1 /, / plain\/internal\/b\.ts:1 /]) assert.equal(byHeading(re)[1], '```' + (re.source.includes('main') ? 'go' : 'typescript'));
  });

  it('falls back to the clone HEAD when the repo has no usable index_meta', async () => {
    await resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs.putJson('app/index_meta.json', { lastIndexedSha: INDEXED_SHA, embeddingProvider: 'pending' });
    await invalidateRetriever();
    try {
      const t = text(await handleSearchTool('search_exact', { query: 'zzmarker', paths: 'svc/' }, ctx()));
      assert.match(t, new RegExp(`\\nhttps://github\\.com/acme/app/blob/${head}/svc/main\\.go#L1-L3\\n`));
    } finally {
      await resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs.putJson('app/index_meta.json', { lastIndexedSha: INDEXED_SHA, embeddingProvider: 'ollama' });
      await invalidateRetriever();
    }
  });

  it('encodes odd paths', async () => {
    const t = text(await handleSearchTool('search_exact', { query: 'zzmarker', paths: "it's/" }, ctx()));
    assert.ok(t.includes(`\nhttps://github.com/acme/app/blob/${INDEXED_SHA}/it's/x.go#L1-L3\n`), t);
    const star = text(await handleSearchTool('search_exact', { query: 'zzmarker', paths: 'a?b/' }, ctx()));
    assert.ok(star.includes(`/blob/${INDEXED_SHA}/a*b/star.go#L1-L3\n`), star);
    const nl = text(await handleSearchTool('search_exact', { query: 'zzmarker', paths: 'line\nbreak/' }, ctx()));
    assert.ok(nl.includes(`/blob/${INDEXED_SHA}/line%0Abreak/n.go#L1-L3\n`), nl);
  });

  it('no sources directory: no link line, otherwise the same answer', async () => {
    const withLinks = text(await handleSearchTool('search_exact', { query: 'zzmarker', maxResults: 50 }, ctx()));
    const sources = process.env.CODE_SEARCH_SOURCES_DIR;
    delete process.env.CODE_SEARCH_SOURCES_DIR;
    try {
      const without = text(await handleSearchTool('search_exact', { query: 'zzmarker', maxResults: 50 }, ctx()));
      assert.doesNotMatch(without, /https:\/\/github\.com/);
      assert.equal(withLinks.split('\n').filter((l) => !/^https:\/\/github\.com\//.test(l)).join('\n'), without);
    } finally { process.env.CODE_SEARCH_SOURCES_DIR = sources; }
  });

  it('get_code_snippet shows the link too', async () => {
    const t = text(await handleSearchTool('get_code_snippet', { id: 'app::svc/main.go::fn0' }, ctx()));
    assert.match(t, new RegExp(`^### app/svc/main\\.go:1-3 — fn0\\nhttps://github\\.com/acme/app/blob/${INDEXED_SHA}/svc/main\\.go#L1-L3\\n\`\`\``));
    const plain = text(await handleSearchTool('get_code_snippet', { id: 'plain::main.go::fn13' }, ctx()));
    assert.match(plain, /^### plain\/main\.go:1-3 — fn13\n```go/);
  });
});

describe('listed schema', () => {
  const props = (name: string): Record<string, any> => registerSearchTools().find((t) => t.name === name)!.inputSchema.properties as any;
  const NAMES = ['search_code', 'search_semantic', 'search_exact'];

  it('flag off: languages and paths are not listed, but are honoured', async () => {
    delete process.env.CODE_SEARCH_FILE_TOOLS;
    for (const t of NAMES) assert.deepEqual(Object.keys(props(t)), ['query', 'maxResults', 'repos']);
    assert.deepEqual(await found({ languages: 'tsx' }), ['app/web/app.tsx']);
    assert.match(text(await handleSearchTool('search_exact', { query: 'x', paths: 5 }, ctx())), /"paths" must be/);
  });

  it('flag on: both are listed, with the descriptions', () => {
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    try {
      for (const t of NAMES) {
        assert.deepEqual(Object.keys(props(t)), ['query', 'maxResults', 'repos', 'languages', 'paths']);
        assert.match(props(t).languages.description, /^Only files in any of these languages, case-insensitive, by name or alias: Go, golang, TypeScript, ts \(default: all\)\. An array, or one name or a comma-separated list/);
        assert.match(props(t).paths.description, /^Only paths matching any of these globs, relative to the repo root: .* \(default: all\)\. An array, or one glob \(case-insensitive\)$/);
      }
    } finally { delete process.env.CODE_SEARCH_FILE_TOOLS; }
  });
});

describe('stale notes for quarantined repos', () => {
  it('a result from a repo the side index holds back carries a note; others and the flag off carry none', async () => {
    const blobs = resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs;
    const at = new Date(Date.now() - 2 * 3_600_000 - 5 * 60_000).toISOString();
    await blobs.putJson('side_manifest.json', {
      format: 1, generation: 3, publishedAt: at,
      main: { version: 1, versionTime: at, rows: 0, deletedRows: 0 }, side: { version: 1, versionTime: at, rows: 0 },
      prev: null, commits: {}, foldEpoch: 0, lastFoldAt: null, vectorIndex: null, blocked: {},
      quarantine: { app: { firstFailedAt: at, lastFailedAt: at, failures: 3, lastGoodCommit: 'b'.repeat(40), reason: 'id c1: column content differs' } },
    });
    try {
      assert.deepEqual(await staleNotes(ctx(), ['app', 'plain']), [], 'flag off: no note');
      process.env.CODE_SEARCH_SIDE_INDEX = '1';
      assert.deepEqual(await staleNotes(ctx(), ['app', 'plain', 'app']), [
        'Note: results from app may be stale: its latest changes failed index verification, so it is served as of commit bbbbbbbbbbbb (stale for 2h 05m).',
      ]);
      assert.deepEqual(await staleNotes(ctx(), ['plain']), []);
    } finally {
      delete process.env.CODE_SEARCH_SIDE_INDEX;
      await blobs.delete('side_manifest.json');
    }
  });
});
