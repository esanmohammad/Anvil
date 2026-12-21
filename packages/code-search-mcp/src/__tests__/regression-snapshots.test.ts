/**
 * Regression snapshots, taken on origin/main 4acaf76 before any
 * file-tool code existed:
 *
 *  - tools/list from the real stdio server: byte-identical with
 *    CODE_SEARCH_FILE_TOOLS off; with it on, additions only: tools
 *    are added, and the only property additions to existing tools are the
 *    ones listed in ALLOWED_PROPERTY_ADDITIONS.
 *  - the answers to 50 fixed calls across the search, graph and profile tools
 *    on a small fixture index built here with the harness's fake embedder.
 *
 * A snapshot changes only when an intended change is stated: rerun
 * with UPDATE_SNAPSHOTS=1 and review the diff of src/__tests__/__snapshots__.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexFromPath, invalidateRetriever, resetLlmConfig } from '@esankhan3/anvil-knowledge-core';

import { handleSearchTool } from '../tools/search.js';
import { handleGraphTool } from '../tools/graph.js';
import { handleProfileTool } from '../tools/profile.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';
import { BIN, tmp, makeRepo, baseEnv, startFakeEmbedder, type FakeEmbedder } from './_harness.js';

const SNAPSHOTS = fileURLToPath(new URL('../../src/__tests__/__snapshots__/', import.meta.url));
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';

/** Compare `actual` with the stored snapshot (or store it under UPDATE_SNAPSHOTS=1). */
function matchSnapshot(file: string, actual: string): void {
  const path = join(SNAPSHOTS, file);
  if (UPDATE) {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  assert.ok(existsSync(path), `snapshot ${file} missing: run once with UPDATE_SNAPSHOTS=1`);
  assert.equal(actual, readFileSync(path, 'utf-8'), `${file} changed`);
}

/** tools/list of the real server over stdio, as raw JSON-RPC (no client-side parsing), and one tools/call. */
async function serverRpc(env: NodeJS.ProcessEnv, call?: { name: string; arguments: object }): Promise<{ tools: unknown[]; called?: any }> {
  const child = spawn(process.execPath, [BIN.mcp, '--local', '--project', 'snap'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    let buf = '';
    const replies = new Map<number, any>();
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.set(msg.id, msg);
      }
    });
    const send = (msg: object) => child.stdin!.write(JSON.stringify(msg) + '\n');
    const reply = async (id: number) => {
      const deadline = Date.now() + 20_000;
      while (!replies.has(id)) {
        if (Date.now() > deadline) throw new Error(`no reply ${id}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return replies.get(id);
    };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'snap', version: '1' } } });
    await reply(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const r = await reply(2);
    assert.ok(Array.isArray(r.result?.tools), JSON.stringify(r));
    if (!call) return { tools: r.result.tools };
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: call });
    return { tools: r.result.tools, called: (await reply(3)).result };
  } finally {
    child.kill('SIGKILL');
  }
}
const listTools = async (env: NodeJS.ProcessEnv): Promise<unknown[]> => (await serverRpc(env)).tools;

/** With the flag on, the only properties added to existing tools. */
const ALLOWED_PROPERTY_ADDITIONS: Record<string, string[]> = {
  search_code: ['languages', 'paths'],
  search_semantic: ['languages', 'paths'],
  search_exact: ['languages', 'paths'],
  list_repos: ['sort', 'direction'],
};

describe('tools/list snapshot', () => {
  let root: string;
  before(() => { root = tmp('cs-snap-list-'); });
  after(() => rmSync(root, { recursive: true, force: true }));
  const env = (flag?: string) => baseEnv({
    home: join(root, 'home'),
    dataDir: join(root, 'data'),
    extra: flag === undefined ? {} : { CODE_SEARCH_FILE_TOOLS: flag },
  });

  it('is byte-identical to origin/main with CODE_SEARCH_FILE_TOOLS unset or off', async () => {
    matchSnapshot('tools-list.json', JSON.stringify(await listTools(env()), null, 2) + '\n');
    if (UPDATE) return;
    for (const off of ['0', '', 'false']) {
      assert.equal(JSON.stringify(await listTools(env(off)), null, 2) + '\n', readFileSync(join(SNAPSHOTS, 'tools-list.json'), 'utf-8'), `CODE_SEARCH_FILE_TOOLS=${JSON.stringify(off)}`);
    }
  });

  it('with CODE_SEARCH_FILE_TOOLS=1 only adds: new tools, and the listed properties on existing ones', async () => {
    if (UPDATE) return;
    type Tool = { name: string; inputSchema: { properties: Record<string, unknown> } };
    const base = JSON.parse(readFileSync(join(SNAPSHOTS, 'tools-list.json'), 'utf-8')) as Tool[];
    const on = await listTools(env('1')) as Tool[];
    assert.deepEqual(on.slice(0, base.length).map((t) => t.name), base.map((t) => t.name), 'existing tools stay in place');
    for (const [i, before] of base.entries()) {
      const { properties, ...rest } = on[i].inputSchema;
      const added = Object.keys(properties).filter((k) => !(k in before.inputSchema.properties));
      for (const k of added) assert.ok(ALLOWED_PROPERTY_ADDITIONS[before.name]?.includes(k), `${before.name}: property "${k}" added`);
      const kept = Object.fromEntries(Object.entries(properties).filter(([k]) => k in before.inputSchema.properties));
      assert.deepEqual({ ...on[i], inputSchema: { ...rest, properties: kept } }, before, `${before.name} changed`);
    }
    const listRepos = on.find((t) => t.name === 'list_repos')!;
    assert.ok('sort' in listRepos.inputSchema.properties && 'direction' in listRepos.inputSchema.properties);
    const baseNames = new Set(base.map((t) => t.name));
    for (const t of on.slice(base.length)) assert.ok(!baseNames.has(t.name), `${t.name} listed twice`);
    for (const name of ['search_code', 'search_semantic', 'search_exact']) {
      const props = Object.keys(on.find((t) => t.name === name)!.inputSchema.properties);
      assert.ok(props.includes('languages') && props.includes('paths'), `${name} lists languages and paths`);
    }
    // list_commits is listed, and the three tools that take a ref describe it alike.
    assert.ok(on.some((t) => t.name === 'list_commits'), 'list_commits is listed');
    for (const name of ['get_line_history', 'get_commit_pull_requests', 'get_pull_request']) assert.ok(on.some((t) => t.name === name), `${name} is listed`);
    const refText = (name: string) => (on.find((t) => t.name === name)!.inputSchema.properties.ref as { description: string }).description;
    for (const name of ['read_file', 'list_tree']) assert.match(refText(name), /^Branch, tag or commit \(full SHA or at least 7 characters\)\. Default: the default branch, as indexed/);
    assert.equal(refText('grep_code'), `${refText('read_file')} Needs repos.`);
  });

  it('the file tools are served by the real server only with the flag on', async () => {
    if (UPDATE) return;
    const repo = makeRepo(join(root, 'sources'), 'app', { 'a.txt': 'hello\n' });
    const call = { name: 'read_file', arguments: { repo: 'app', path: 'a.txt' } };
    const off = await serverRpc({ ...env('0'), CODE_SEARCH_SOURCES_DIR: join(repo, '..') }, call);
    assert.equal(off.called?.isError, true);
    assert.match(off.called?.content?.[0]?.text, /Unknown tool: read_file/);
    const on = await serverRpc({ ...env('1'), CODE_SEARCH_SOURCES_DIR: join(repo, '..') }, call);
    assert.notEqual(on.called?.isError, true, JSON.stringify(on.called));
    assert.match(on.called?.content?.[0]?.text, /^# app\/a\.txt\n.*\nCommit: [0-9a-f]{40} · \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n\n1\thello$/);
    const noRoot = await serverRpc(env('1'), call);
    assert.match(noRoot.called?.content?.[0]?.text, /sources not available yet/);
  });
});

// ---------------------------------------------------------------------------
// Output snapshot: 50 fixed calls on a fixture index
// ---------------------------------------------------------------------------

const PROJECT = 'snap';
const ENV_KEYS = [
  'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_EMBEDDING_BASE_URL', 'CODE_SEARCH_EMBEDDING_MODEL',
  'CODE_SEARCH_EMBEDDING_DIMENSIONS', 'CODE_SEARCH_RERANKER_PROVIDER', 'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE',
  'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE', 'CODE_SEARCH_INDEX_CONCURRENCY',
];

/** search_graph ranks by degree only: nodes of equal degree come in index-build order, so compare each tie as a set. */
function canonicalTies(text: string): string {
  const lines = text.split('\n');
  const degree = (l: string) => /— degree (\d+) {2}`/.exec(l)?.[1];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (degree(lines[i]) !== undefined && j < lines.length && degree(lines[j]) === degree(lines[i])) j++;
    lines.splice(i, j - i, ...lines.slice(i, j).sort());
    i = j;
  }
  return lines.join('\n');
}

/**
 * Three small repos with calls, imports, a shared topic, an HTTP route and a Go
 * and Python file. Repos and files are created in byte order, the order both
 * APFS and a small ext4 directory list them in, so the index is built the same way on either.
 */
function makeFixture(root: string): string {
  const ws = join(root, 'ws');
  makeRepo(ws, 'billing', {
    'package.json': '{"name":"billing","version":"1.0.0"}',
    'src/billing.ts': [
      "const ORDER_TOPIC = 'orders.created';",
      'export function computeTax(cents: number): number {',
      '  return Math.round(cents * 0.2);',
      '}',
      'export function chargeOrder(orderId: string, cents: number) {',
      '  const tax = computeTax(cents);',
      '  return { orderId, total: cents + tax, charged: true };',
      '}',
      'export function onOrderCreated(msg: { id: string; cents: number }) {',
      '  return chargeOrder(msg.id, msg.cents);',
      '}',
      "export const subscription = { topic: ORDER_TOPIC, handler: onOrderCreated };",
    ].join('\n') + '\n',
    'src/client.ts': [
      'export async function fetchOrder(id: string) {',
      '  const res = await fetch(`http://orders/api/orders/${id}`);',
      '  return res.json();',
      '}',
    ].join('\n') + '\n',
  });
  makeRepo(ws, 'inventory', {
    'go.mod': 'module example.com/inventory\n\ngo 1.22\n',
    'report.py': [
      'def summarize(stocks):',
      '    return {s["sku"]: s["count"] for s in stocks}',
      '',
      'def low_stock(stocks, threshold=5):',
      '    return [s for s in summarize(stocks) if s < threshold]',
    ].join('\n') + '\n',
    'stock.go': [
      'package inventory',
      '',
      'type Stock struct {',
      '\tSKU   string',
      '\tCount int',
      '}',
      '',
      'func Reserve(s *Stock, n int) bool {',
      '\tif !canReserve(s, n) {',
      '\t\treturn false',
      '\t}',
      '\ts.Count -= n',
      '\treturn true',
      '}',
      '',
      'func canReserve(s *Stock, n int) bool {',
      '\treturn s.Count >= n',
      '}',
    ].join('\n') + '\n',
  });
  makeRepo(ws, 'orders', {
    'package.json': '{"name":"orders","version":"1.0.0","dependencies":{"express":"^4.0.0"}}',
    'src/http.ts': [
      "import { createOrder } from './orders';",
      'export function registerRoutes(app: any) {',
      "  app.post('/api/orders', (req: any, res: any) => res.json(createOrder(req.body.id, req.body.cents)));",
      '}',
    ].join('\n') + '\n',
    'src/orders.ts': [
      "import { validateOrder } from './validate';",
      "export const ORDER_TOPIC = 'orders.created';",
      'export interface Order { id: string; cents: number; status: string }',
      'export function createOrder(id: string, cents: number): Order {',
      '  validateOrder(id, cents);',
      "  publish(ORDER_TOPIC, { id, cents });",
      "  return { id, cents, status: 'new' };",
      '}',
      'export function cancelOrder(order: Order): Order {',
      "  return { ...order, status: 'cancelled' };",
      '}',
      'function publish(topic: string, payload: object) {',
      '  return { topic, payload };',
      '}',
    ].join('\n') + '\n',
    'src/validate.ts': [
      'export function validateOrder(id: string, cents: number) {',
      "  if (!id) throw new Error('order id required');",
      "  if (cents <= 0) throw new Error('amount must be positive');",
      '  return true;',
      '}',
      'export function unusedHelper() {',
      "  return 'never called';",
      '}',
    ].join('\n') + '\n',
  });
  return ws;
}

/** The 50 fixed calls: [tool, args]. Includes argument errors, whose text is output too. */
const CALLS: Array<[string, Record<string, unknown>]> = [
  ['search_code', { query: 'create an order and publish it' }],
  ['search_code', { query: 'compute tax for an order', maxResults: 3 }],
  ['search_code', { query: 'reserve stock', repos: 'inventory' }],
  ['search_code', { query: 'validate order amount', repos: ['orders', 'billing'] }],
  ['search_code', { query: 'http route', repos: 'billing, orders', maxResults: 2 }],
  ['search_code', { query: 'summarize stocks' }],
  ['search_code', { query: 'zzzz-no-such-thing-qqqq', repos: 'nope' }],
  ['search_code', { query: '   ' }],
  ['search_semantic', { query: 'charge the customer' }],
  ['search_semantic', { query: 'cancel an order', maxResults: 1 }],
  ['search_semantic', { query: 'low stock threshold', repos: 'inventory' }],
  ['search_semantic', { query: 'order topic subscription', repos: ['billing'] }],
  ['search_exact', { query: 'createOrder' }],
  ['search_exact', { query: 'computeTax', maxResults: 2 }],
  ['search_exact', { query: 'orders.created' }],
  ['search_exact', { query: 'canReserve', repos: 'inventory' }],
  ['search_exact', { query: 'validateOrder', repos: ['billing'] }],
  ['search_exact', { query: 'amount must be positive' }],
  ['search_exact', { query: 'low_stock' }],
  ['search_exact', { query: 'x', repos: ' , ' }],
  ['get_code_snippet', { id: 'orders::src/orders.ts::createOrder' }],
  ['get_code_snippet', { repo: 'billing', file: 'src/billing.ts', entity: 'chargeOrder' }],
  ['get_code_snippet', { repo: 'inventory', file: 'stock.go' }],
  ['get_code_snippet', { id: 'orders::src/missing.ts::nothing' }],
  ['get_repo_graph', { repo: 'orders' }],
  ['get_repo_graph', { repo: 'inventory', limit: 3 }],
  ['get_cross_repo_edges', {}],
  ['get_cross_repo_edges', { repo: 'billing' }],
  ['find_callers', { function: 'validateOrder' }],
  ['find_callers', { function: 'computeTax', repo: 'billing' }],
  ['find_callers', { function: 'order', fuzzy: true }],
  ['find_callers', { function: 'createOrder', relations: ['imports'] }],
  ['find_dependencies', { function: 'createOrder' }],
  ['find_dependencies', { function: 'chargeOrder', repo: 'billing' }],
  ['find_dependencies', { function: 'Reserve' }],
  ['impact_analysis', { repo: 'orders', file: 'src/validate.ts' }],
  ['impact_analysis', { repo: 'billing', file: 'src/billing.ts', entity: 'computeTax', depth: 3 }],
  ['trace_path', { from: 'registerRoutes', to: 'validateOrder' }],
  ['trace_path', { from: 'onOrderCreated' }],
  ['trace_path', { from: 'computeTax', direction: 'callers', maxDepth: 2 }],
  ['find_dead_code', { repo: 'orders' }],
  ['find_dead_code', { repo: 'inventory', limit: 2 }],
  ['get_architecture', {}],
  ['search_graph', { name: 'order' }],
  ['search_graph', { type: 'function', repo: 'billing' }],
  ['search_graph', { file: 'stock', minDegree: 1, limit: 5 }],
  ['list_repos', {}],
  ['list_repos', { query: 'go', limit: 1 }],
  ['get_repo_profile', { repo: 'orders' }],
  ['detect_changes', { repo: 'billing' }],
];

describe('output snapshot of 50 fixed calls', () => {
  let root: string;
  let ws: string;
  let embedder: FakeEmbedder;
  const stash: Record<string, string | undefined> = {};
  const ctx = (): ServerContext => ({
    projectName: PROJECT,
    directoryPath: ws,
    indexReady: true,
    startedAt: 0,
    indexing: {
      status: 'idle', phase: null, message: null, percent: 0,
      startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
    },
  });

  before(async () => {
    for (const k of ENV_KEYS) stash[k] = process.env[k];
    root = tmp('cs-snap-out-');
    embedder = await startFakeEmbedder(47400);
    process.env.CODE_SEARCH_DATA_DIR = join(root, 'data');
    process.env.CODE_SEARCH_EMBEDDING_PROVIDER = 'custom';
    process.env.CODE_SEARCH_EMBEDDING_BASE_URL = embedder.url;
    process.env.CODE_SEARCH_EMBEDDING_MODEL = 'fake';
    process.env.CODE_SEARCH_EMBEDDING_DIMENSIONS = '16';
    process.env.CODE_SEARCH_RERANKER_PROVIDER = 'none';
    process.env.ANVIL_LLM_MODE = 'none';
    process.env.CODE_SEARCH_LLM_MODE = 'none';
    // Fixed commit dates: the same fixture gives the same commit ids every run.
    process.env.GIT_AUTHOR_DATE = '2026-12-01T00:00:00Z';
    process.env.GIT_COMMITTER_DATE = '2026-12-01T00:00:00Z';
    // One repo at a time: parallel workers merge the graph in the order they finish.
    process.env.CODE_SEARCH_INDEX_CONCURRENCY = '1';
    resetServerConfig();
    resetLlmConfig();
    ws = makeFixture(root);
    await indexFromPath(PROJECT, ws, { config: resolvedKnowledgeConfig() });
    // detect_changes diffs the working tree: one fixed edit after indexing.
    writeFileSync(join(ws, 'billing', 'src', 'billing.ts'),
      readFileSync(join(ws, 'billing', 'src', 'billing.ts'), 'utf-8').replace('cents * 0.2', 'cents * 0.25'));
  });

  after(async () => {
    await invalidateRetriever();
    await embedder.close();
    rmSync(root, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (stash[k] === undefined) delete process.env[k];
      else process.env[k] = stash[k];
    }
    resetServerConfig();
    resetLlmConfig();
  });

  async function answers(): Promise<string> {
    const out: Array<{ tool: string; args: Record<string, unknown>; isError: boolean; text: string }> = [];
    for (const [tool, args] of CALLS) {
      const r = (await handleSearchTool(tool, args, ctx()))
        ?? (await handleGraphTool(tool, args, ctx()))
        ?? (await handleProfileTool(tool, args, ctx()));
      assert.ok(r, `${tool} not handled`);
      const raw = r.content.map((c) => c.text).join('\n').split(root).join('<TMP>');
      const text = tool === 'search_graph' ? canonicalTies(raw) : raw;
      out.push({ tool, args, isError: r.isError === true, text });
    }
    return JSON.stringify(out, null, 2) + '\n';
  }

  it('answers are identical to the snapshot, and the same on a second run', async () => {
    assert.equal(CALLS.length, 50);
    const first = await answers();
    const stored = UPDATE ? first : readFileSync(join(SNAPSHOTS, 'output-50.json'), 'utf-8');
    // Name the first call whose answer changed before comparing the whole file.
    const want = JSON.parse(stored) as unknown[];
    const got = JSON.parse(first) as unknown[];
    for (let i = 0; i < want.length; i++) assert.deepEqual(got[i], want[i], `call ${i + 1} ${JSON.stringify(CALLS[i])}`);
    matchSnapshot('output-50.json', first);
    assert.equal(await answers(), first, 'same calls, same index, different answers');
  });
});
