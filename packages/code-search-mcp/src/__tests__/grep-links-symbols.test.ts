/**
 * grep_code's permalinks and containing-symbol lines (tools/grep.ts)
 * on a real zoekt-webserver and a real index (buildKB + embed with
 * a fake embedder): link per file at Zoekt's commit, `@ ...` lines for a
 * function, a Class.method and top level, the printed id accepted by the graph
 * tools, files mode, commit mismatch, a store that fails, an index that is not
 * ready, and the token bound.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tmpDir, git, indexRepo, makeRepo, rng, startZoekt, freePort, ZOEKT_SKIP_REASON, type ZoektServer } from './_zoekt.js';
import { startFakeEmbedder, type FakeEmbedder } from './_harness.js';
import { handleGrepTool } from '../tools/grep.js';
import { handleGraphTool } from '../tools/graph.js';
import { estimateTokens } from '../zoekt/index.js';
import type { ServerContext } from '../server.js';

const skip = ZOEKT_SKIP_REASON;
const DATA = tmpDir('gls-data-');
const PROJECT = 'gls';
const KEYS = ['CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_EMBEDDING_BASE_URL', 'CODE_SEARCH_EMBEDDING_MODEL',
  'CODE_SEARCH_EMBEDDING_DIMENSIONS', 'CODE_SEARCH_RERANKER_PROVIDER', 'CODE_SEARCH_LLM_MODE', 'ANVIL_LLM_MODE', 'CODE_SEARCH_FILE_TOOLS',
  'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_SEARCH_HOST'];
const stash = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

type Result = { content: Array<{ text: string }>; isError?: boolean };
const text = (r: Result): string => r.content[0].text;

function ctx(over: Partial<ServerContext> = {}): ServerContext {
  return {
    projectName: PROJECT, directoryPath: null, indexReady: true, startedAt: 0,
    indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
    ...over,
  };
}
async function grep(args: Record<string, unknown>, c: ServerContext = ctx()): Promise<string> {
  const r = (await handleGrepTool('grep_code', args, c)) as Result;
  assert.ok(r);
  assert.notEqual(r.isError, true, text(r));
  return text(r);
}

const APP = [
  "import { helper } from './helper'; // NEEDLE", // 1
  '',                                      // 2
  'export function alpha(x: number) {',    // 3
  '  const found = x + 1; // NEEDLE',      // 4
  '  return helper(found);',               // 5
  '}',                                     // 6
  '',                                      // 7
  'export class Box {',                    // 8
  '  size = 1;',                           // 9
  '  open(y: number) {',                   // 10
  '    return y * 2; // NEEDLE',           // 11
  '  }',                                   // 12
  '}',                                     // 13
  '',                                      // 14
  'export const top = 1; // NEEDLE',       // 15
].join('\n') + '\n';
const HELPER = 'export function helper(n: number) {\n  return n;\n}\n';
const BIG = `export function big() {\n${Array.from({ length: 400 }, (_, i) => `  const v${i} = compute(${i}, 'NEEDLE-${i % 7}');`).join('\n')}\n}\n`;

describe('grep_code links and containing symbols', { skip }, () => {
  let root = '';
  let indexDir = '';
  let server: ZoektServer;
  let embedder: FakeEmbedder;
  let head = '';
  let driftHead = '';

  before(async () => {
    process.env.CODE_SEARCH_DATA_DIR = DATA;
    process.env.CODE_SEARCH_LLM_MODE = 'none';
    process.env.ANVIL_LLM_MODE = 'none';
    process.env.CODE_SEARCH_RERANKER_PROVIDER = 'none';
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    delete process.env.CODE_SEARCH_SEARCH_HOST;
    embedder = await startFakeEmbedder(await freePort());
    process.env.CODE_SEARCH_EMBEDDING_PROVIDER = 'custom';
    process.env.CODE_SEARCH_EMBEDDING_BASE_URL = embedder.url;
    process.env.CODE_SEARCH_EMBEDDING_MODEL = 'fake';
    process.env.CODE_SEARCH_EMBEDDING_DIMENSIONS = '16';

    root = tmpDir('gls-repos-');
    indexDir = tmpDir('gls-index-');
    makeRepo(root, 'acme', {
      'src/app.ts': APP, 'src/helper.ts': HELPER, 'src/big.ts': BIG, 'conf/settings.yaml': 'name: NEEDLE\nother: 1\n',
      'docs/guide.md': '# Guide\n\nNEEDLE here\n',
    }, { origin: 'https://github.com/Acme/acme-app.git' });
    makeRepo(root, 'plain', { 'a.ts': 'export function p() {\n  return "NEEDLE";\n}\n' });
    makeRepo(root, 'drift', { 'd.ts': 'export function d() {\n  return "NEEDLE";\n}\n' }, { origin: 'https://github.com/Acme/drift.git' });

    // The knowledge index is built now; "drift" then moves on, so Zoekt reads a newer commit than the index.
    const { buildKBFromPath, embedFromPath } = await import('@esankhan3/anvil-knowledge-core');
    const { resolvedKnowledgeConfig } = await import('../core/env-config.js');
    const config = resolvedKnowledgeConfig();
    await buildKBFromPath(PROJECT, root, { config });
    await embedFromPath(PROJECT, { config });
    const { invalidateRetriever } = await import('@esankhan3/anvil-knowledge-core');
    await invalidateRetriever(PROJECT);

    writeFileSync(join(root, 'drift', 'd.ts'), 'export function d() {\n  return "NEEDLE";\n}\n// more\n');
    git(join(root, 'drift'), 'add', '-A');
    git(join(root, 'drift'), 'commit', '-q', '-m', 'second');
    head = git(join(root, 'acme'), 'rev-parse', 'HEAD').trim();
    driftHead = git(join(root, 'drift'), 'rev-parse', 'HEAD').trim();
    for (const f of ['acme', 'plain', 'drift']) indexRepo(indexDir, join(root, f));
    server = await startZoekt(indexDir, 3);
    process.env.CODE_SEARCH_SOURCES_DIR = root;
    process.env.CODE_SEARCH_ZOEKT_ADDR = server.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = indexDir;
  });

  after(async () => {
    await server?.stop();
    await embedder?.close();
    const { invalidateRetriever } = await import('@esankhan3/anvil-knowledge-core');
    await invalidateRetriever(PROJECT);
    for (const k of KEYS) { if (stash[k] === undefined) delete process.env[k]; else process.env[k] = stash[k]; }
    for (const d of [root, indexDir, DATA]) rmSync(d, { recursive: true, force: true });
  });

  it('a link under each heading: the commit Zoekt read, the first matching line; the heading keeps its place', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'acme', paths: ['src/app.ts', 'docs/guide.md'], mode: 'files' });
    assert.match(out, new RegExp(`### acme/src/app\\.ts \\(4 matches\\)\\nhttps://github\\.com/Acme/acme-app/blob/${head}/src/app\\.ts#L1\\n`));
    // A rendered file needs ?plain=1 for the line anchor to work.
    assert.match(out, new RegExp(`### acme/docs/guide\\.md \\(1 match\\)\\nhttps://github\\.com/Acme/acme-app/blob/${head}/docs/guide\\.md\\?plain=1#L3$`));
  });

  it('a clone with no GitHub origin: no link line', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'plain' });
    assert.doesNotMatch(out, /github\.com/);
    assert.match(out, /### plain\/a\.ts \(1 match\)\n(@ [^\n]*\n)?2:/);
  });

  it('lines mode: the function, Class.method and top level around each line, with graph ids', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'acme', paths: 'src/app.ts' });
    const rows = out.split('\n');
    const at = rows.indexOf('### acme/src/app.ts (4 matches)');
    assert.ok(at > 0, out);
    assert.deepEqual(rows.slice(at + 2, at + 10), [
      '@ top level',
      "1: import { helper } from './helper'; // NEEDLE",
      '@ function alpha · id acme::src/app.ts::alpha',
      '4:   const found = x + 1; // NEEDLE',
      '@ method Box.open · id acme::src/app.ts::Box.open',
      '11:     return y * 2; // NEEDLE',
      '@ const top · id acme::src/app.ts::top',
      '15: export const top = 1; // NEEDLE',
    ]);
  });

  it('the printed id is a graph id: find_callers does not answer "not found"', async () => {
    const r = (await handleGraphTool('find_callers', { function: 'acme::src/app.ts::alpha' }, ctx())) as Result;
    assert.doesNotMatch(text(r), /not found/i, text(r));
    const r2 = (await handleGraphTool('find_callers', { function: 'acme::src/app.ts::Box.open' }, ctx())) as Result;
    assert.doesNotMatch(text(r2), /not found/i, text(r2));
  });

  it('a file whose lines are all top level (YAML, Markdown) gets no symbol line; files mode has none anywhere', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'acme', paths: ['conf/*.yaml', 'docs/'] });
    assert.doesNotMatch(out, /^@ /m);
    assert.doesNotMatch(await grep({ pattern: 'NEEDLE', repos: 'acme', mode: 'files' }), /^@ /m);
  });

  it('a function split over several chunks shows one name, never name$2', async () => {
    const out = await grep({ pattern: 'NEEDLE-3', repos: 'acme', paths: 'src/big.ts', maxResults: 5 });
    assert.match(out, /^@ function big · id acme::src\/big\.ts::big$/m);
    assert.doesNotMatch(out, /\$\d/);
    // One symbol line for the whole run, however many chunks it spans.
    assert.equal(out.split('\n').filter((l) => l.startsWith('@ ')).length, 1, out);
  });

  it('the index at another commit than Zoekt read: link, but no symbols', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'drift' });
    assert.match(out, new RegExp(`https://github\\.com/Acme/drift/blob/${driftHead}/d\\.ts#L2`));
    assert.doesNotMatch(out, /^@ /m);
    assert.doesNotMatch(out, /Note:/);
  });

  it('indexReady false: neither symbols nor a note; the links stay', async () => {
    const out = await grep({ pattern: 'NEEDLE', repos: 'acme', paths: 'src/app.ts' }, ctx({ indexReady: false }));
    assert.doesNotMatch(out, /^@ |Note:/m);
    assert.match(out, /https:\/\/github\.com\/Acme\/acme-app\/blob\//);
  });

  it('an index that cannot be read: no symbols and the fixed note, within the header reserve', async () => {
    writeFileSync(join(DATA, 'gls-broken'), 'not a directory'); // the project's index folder cannot be created
    const out = await grep({ pattern: 'NEEDLE', repos: 'acme', paths: 'src/app.ts' }, ctx({ projectName: 'gls-broken' }));
    assert.match(out, /^Note: the function or class containing each line is not shown: the search index is not available\.$/m);
    assert.doesNotMatch(out, /^@ /m);
    assert.match(out, /https:\/\/github\.com\/Acme\/acme-app\/blob\//);
  });

  it('the symbol lookup covers the files shown, not every candidate up to maxResults', async () => {
    const { getRetriever } = await import('@esankhan3/anvil-knowledge-core');
    const { resolvedKnowledgeConfig } = await import('../core/env-config.js');
    const store = (await getRetriever(PROJECT, resolvedKnowledgeConfig())).vectorStore;
    const asked: number[] = [];
    const original = store.fileChunkRanges.bind(store);
    store.fileChunkRanges = (files) => { asked.push(files.length); return original(files); };
    try {
      // big.ts, fourth in Zoekt's score order, fills the answer: the other files hold NEEDLE too (maxResults 50 asks for all of them).
      // drift's index is at another commit than its clone, so it gets no symbols and is not looked up.
      const out = await grep({ pattern: 'NEEDLE', maxTokens: 1500 });
      const headings = out.split('\n').filter((l) => l.startsWith('### '));
      const shown = headings.length;
      assert.ok(shown >= 1 && shown < 5, out);
      assert.deepEqual(asked, [headings.filter((h) => !h.startsWith('### drift/')).length], out);
    } finally {
      store.fileChunkRanges = original;
    }
  });

  it('property: for random maxTokens and maxResults the whole answer fits maxTokens, symbol lines included', async () => {
    const r = rng(Number(process.env.GREP_SEED ?? 20261211));
    for (let i = 0; i < 40; i++) {
      const maxTokens = 1000 + Math.floor(r() * 1500);
      const maxResults = 1 + Math.floor(r() * 6);
      const contextLines = Math.floor(r() * 3);
      const out = await grep({ pattern: 'NEEDLE', maxTokens, maxResults, contextLines });
      assert.ok(estimateTokens(out) <= maxTokens, `maxTokens ${maxTokens} maxResults ${maxResults} contextLines ${contextLines}: ${estimateTokens(out)} tokens (GREP_SEED=${process.env.GREP_SEED ?? 20261211})`);
    }
  });
});
