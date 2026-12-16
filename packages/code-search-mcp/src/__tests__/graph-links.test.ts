/**
 * Permalinks on the graph tools. The answers to a fixed call per
 * tool were recorded before the change (__snapshots__/graph-output-before-links.json,
 * taken with UPDATE_SNAPSHOTS=1 on the code without links). Here, for each of
 * the 10 tools:
 *  - with no clone of the repos under the clone root, the answer is that
 *    snapshot byte for byte;
 *  - with clones that have GitHub origins, the answer minus its link lines is
 *    that snapshot byte for byte, and the link lines are the ones expected.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  createSystemGraphSqliteWriter,
  invalidateRetriever,
  type CrossRepoEdge,
  type GraphifyOutput,
} from '@esankhan3/anvil-knowledge-core';

import { handleGraphTool } from '../tools/graph.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { resetServerConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const PROJECT = 'gtl';
const SNAPSHOT = join(fileURLToPath(new URL('../../src/__tests__/__snapshots__/', import.meta.url)), 'graph-output-before-links.json');
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';

let tmp = '';
let ws = '';
let emptyRoot = '';
let headSha = '';
let webHead = '';
const stash: Record<string, string | undefined> = {};
const INDEXED = 'ab'.repeat(20);
const STALE = 'cd'.repeat(20);

function ctx(directoryPath: string | null): ServerContext {
  return {
    projectName: PROJECT,
    directoryPath,
    indexReady: true,
    startedAt: 0,
    indexing: {
      status: 'idle', phase: null, message: null, percent: 0,
      startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
    },
  };
}

const text = (r: any): string => r?.content?.[0]?.text ?? '';
const LINK = /^https:\/\/github\.com\/\S+$/;
const stripLinks = (t: string): string => t.split('\n').filter((l) => !LINK.test(l)).join('\n');
const linkLines = (t: string): string[] => t.split('\n').filter((l) => LINK.test(l));

const mod = (file: string) => ({ id: file, label: file.split('/').pop(), type: 'module', file });
const ent = (file: string, name: string, type = 'function') => ({ id: `${file}::${name}`, label: name, type, file });
const contains = (file: string, name: string) => ({ source: file, target: `${file}::${name}`, type: 'contains', confidence: 1 });
const rel = (s: string, t: string, type: string, confidence = 0.9) => ({ source: s, target: t, type, confidence });

const SERVER_TS = [
  "import express from 'express';",
  'const app = express();',
  'export async function getOrderById(req: any, res: any) {',
  '  res.json({ id: req.params.id });',
  '}',
  'export function listOrders(req: any, res: any) {',
  '  res.json([]);',
  '}',
  'export function publishOrderCreated(order: any) {',
  '  return order;',
  '}',
  "app.get('/api/orders/:id', getOrderById);",
  "app.get('/api/orders', listOrders);",
].join('\n') + '\n';
const REFUNDS_TS = 'export function refund(id: string) {\n  return id;\n}\n';

const ORDERS: GraphifyOutput = {
  nodes: [
    mod('src/server.ts'), ent('src/server.ts', 'getOrderById'), ent('src/server.ts', 'listOrders'), ent('src/server.ts', 'publishOrderCreated'),
    mod('src/checkout.ts'), ent('src/checkout.ts', 'checkoutHandler'),
    mod('src/cart.ts'), ent('src/cart.ts', 'cartTotal'),
    mod('src/refunds.ts'), ent('src/refunds.ts', 'refund'),
    mod('src/pipeline/chainA.ts'), ent('src/pipeline/chainA.ts', 'startPipeline'),
    mod('src/pipeline/chainB.ts'), ent('src/pipeline/chainB.ts', 'stepTwo'),
    mod('src/pipeline/stepThree.ts'), ent('src/pipeline/stepThree.ts', 'stepThree'),
    { id: 'pkg::@o/core', label: '@o/core', type: 'package', file: 'packages/core' },
  ],
  links: [
    contains('src/server.ts', 'getOrderById'), contains('src/server.ts', 'listOrders'), contains('src/server.ts', 'publishOrderCreated'),
    contains('src/checkout.ts', 'checkoutHandler'), contains('src/cart.ts', 'cartTotal'), contains('src/refunds.ts', 'refund'),
    contains('src/pipeline/chainA.ts', 'startPipeline'), contains('src/pipeline/chainB.ts', 'stepTwo'), contains('src/pipeline/stepThree.ts', 'stepThree'),
    rel('src/pipeline/chainA.ts::startPipeline', 'src/pipeline/chainB.ts::stepTwo', 'calls'),
    rel('src/pipeline/chainB.ts::stepTwo', 'src/pipeline/stepThree.ts::stepThree', 'calls'),
    rel('src/cart.ts::cartTotal', 'src/checkout.ts::checkoutHandler', 'calls'),
    rel('src/checkout.ts::checkoutHandler', 'src/server.ts::getOrderById', 'calls'),
    rel('src/checkout.ts::checkoutHandler', 'src/refunds.ts::refund', 'calls'),
    rel('src/checkout.ts', 'src/refunds.ts', 'imports', 1),
  ],
};
const WEB: GraphifyOutput = { nodes: [mod('src/api/orders.ts'), ent('src/api/orders.ts', 'fetchOrder')], links: [contains('src/api/orders.ts', 'fetchOrder')] };
const ANALYTICS: GraphifyOutput = { nodes: [mod('consumer.py'), ent('consumer.py', 'consume')], links: [contains('consumer.py', 'consume')] };
const MONO: GraphifyOutput = {
  nodes: [{ id: 'pkg::@m/a', label: '@m/a', type: 'package', file: 'packages/a' }, { id: 'pkg::@m/b', label: '@m/b', type: 'package', file: 'packages/b' }],
  links: [],
};
const CROSS: CrossRepoEdge[] = [
  {
    sourceRepo: 'web-app', sourceNode: 'src/api/orders.ts::/api/orders/:param', targetRepo: 'orders-svc', targetNode: 'src/server.ts::/api/orders/:param',
    edgeType: 'http', evidence: 'API endpoint: /api/orders/:param', confidence: 0.8,
  },
  {
    sourceRepo: 'analytics-py', sourceNode: 'consumer.py::order-created', targetRepo: 'orders-svc', targetNode: 'src/server.ts::order-created',
    edgeType: 'event-schema', evidence: 'Shared event/topic: order-created', confidence: 0.85,
  },
  {
    sourceRepo: 'orders-svc', sourceNode: 'env::DB_URL', targetRepo: 'web-app', targetNode: 'env::DB_URL',
    edgeType: 'env-var', evidence: 'Shared env var: DB_URL', confidence: 0.7,
  },
  {
    sourceRepo: 'mono', sourceNode: 'pkg::@m/a', targetRepo: 'mono', targetNode: 'pkg::@m/b',
    edgeType: 'workspace-dep', evidence: '@m/a depends on @m/b (packages/a/package.json)', confidence: 1,
  },
];

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();

/** A clone with one commit and the given origin (none when `origin` is empty). */
function clone(name: string, files: Record<string, string>, origin: string): string {
  const dir = join(ws, name);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  git(dir, 'init', '-q');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

before(async () => {
  for (const k of ['CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR']) stash[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), 'cs-gtl-'));
  process.env.CODE_SEARCH_DATA_DIR = tmp;
  resetServerConfig();
  const kb = join(tmp, PROJECT);
  mkdirSync(join(kb, 'orders-svc'), { recursive: true });
  mkdirSync(join(kb, 'web-app'), { recursive: true });
  const w = await createSystemGraphSqliteWriter(kb);
  assert.ok(w, 'no sqlite driver');
  for (const [name, g] of [['orders-svc', ORDERS], ['web-app', WEB], ['analytics-py', ANALYTICS], ['mono', MONO]] as const) w.addRepoGraph(name, g);
  w.addCrossRepoEdges(CROSS);
  w.finalize();
  writeFileSync(join(kb, 'orders-svc', 'graph.json'), JSON.stringify(ORDERS));
  writeFileSync(join(kb, 'chunks.json'), '');
  // orders-svc was indexed at INDEXED (not its HEAD); web-app is mid-cycle: its stale sha must not be used.
  writeFileSync(join(kb, 'orders-svc', 'index_meta.json'), JSON.stringify({ lastIndexedSha: INDEXED, embeddingProvider: 'openai' }));
  writeFileSync(join(kb, 'web-app', 'index_meta.json'), JSON.stringify({ lastIndexedSha: STALE, embeddingProvider: 'pending' }));
  writeFileSync(join(kb, 'orders-svc', 'profile.json'), JSON.stringify({
    name: 'orders-svc', role: 'service', domain: 'orders', description: 'Orders API.', technologies: ['ts'],
    exposes: [], consumes: [], entryPoints: ['src/server.ts', 'cmd/missing.go', 'Dockerfile'],
    profiledAt: '2026-12-06T00:00:00Z', profiledBy: 'test', fingerprintHash: 'x',
  }));

  ws = mkdtempSync(join(tmpdir(), 'cs-gtl-ws-'));
  emptyRoot = mkdtempSync(join(tmpdir(), 'cs-gtl-empty-'));
  headSha = clone('orders-svc', { 'src/server.ts': SERVER_TS, 'src/refunds.ts': REFUNDS_TS }, 'https://x-access-token:SECRET@github.com/Acme/orders-svc.git');
  webHead = clone('web-app', { 'src/api/orders.ts': 'export const x = 1;\n' }, 'git@github.com:Acme/web.app.git');
  clone('analytics-py', { 'consumer.py': 'def consume(): pass\n' }, 'https://gitlab.com/acme/analytics-py.git');
});

after(async () => {
  await invalidateRetriever();
  clearRepoIdentityCache();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
  rmSync(emptyRoot, { recursive: true, force: true });
  for (const [k, v] of Object.entries(stash)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetServerConfig();
});

interface Call { id: string; tool: string; args: Record<string, unknown>; setup?: () => void; teardown?: () => void }

const orders = () => join(ws, 'orders-svc');
const CALLS: Call[] = [
  { id: 'get_repo_graph', tool: 'get_repo_graph', args: { repo: 'orders-svc' } },
  { id: 'get_cross_repo_edges', tool: 'get_cross_repo_edges', args: {} },
  { id: 'find_callers', tool: 'find_callers', args: { function: 'getOrderById' } },
  { id: 'find_dependencies', tool: 'find_dependencies', args: { function: 'checkoutHandler', relations: ['all'] } },
  { id: 'impact_analysis', tool: 'impact_analysis', args: { repo: 'orders-svc', file: 'src/server.ts', entity: 'getOrderById' } },
  { id: 'trace_path path', tool: 'trace_path', args: { from: 'startPipeline', to: 'stepThree' } },
  { id: 'trace_path reachable', tool: 'trace_path', args: { from: 'cartTotal' } },
  { id: 'find_dead_code', tool: 'find_dead_code', args: { repo: 'orders-svc' } },
  { id: 'get_architecture', tool: 'get_architecture', args: { repo: 'orders-svc' } },
  { id: 'search_graph', tool: 'search_graph', args: { name: '^step|^refund|^fetch|^consume' } },
  { id: 'search_graph modules', tool: 'search_graph', args: { type: 'module', repo: 'orders-svc' } },
  {
    id: 'detect_changes', tool: 'detect_changes', args: { repo: 'orders-svc', baseSha: '<HEAD>', limit: 10 },
    setup: () => {
      writeFileSync(join(orders(), 'src', 'server.ts'), SERVER_TS.replace('res.json({ id: req.params.id });', 'res.json({ id: Number(req.params.id) });'));
      writeFileSync(join(orders(), 'src', 'added.ts'), 'export const added = 1;\n');
      git(orders(), 'add', 'src/added.ts');
      git(orders(), 'rm', '-q', 'src/refunds.ts');
    },
    teardown: () => { git(orders(), 'reset', '-q', '--hard'); rmSync(join(orders(), 'src', 'added.ts'), { force: true }); },
  },
];

/** Run a call with the clone root at `root`; the base sha placeholder is replaced by the real one. */
async function run(c: Call, root: string): Promise<string> {
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  clearRepoIdentityCache();
  c.setup?.();
  try {
    const args = { ...c.args, ...(c.args.baseSha ? { baseSha: headSha } : {}) };
    const r = await handleGraphTool(c.tool, args, ctx(ws));
    assert.ok(r && !(r as any).isError, `${c.id}: ${text(r)}`);
    return text(r).replace(`Changes since ${headSha.slice(0, 7)}`, 'Changes since <BASE>');
  } finally {
    c.teardown?.();
  }
}

const snapshot: Record<string, string> = existsSync(SNAPSHOT) && !UPDATE ? JSON.parse(readFileSync(SNAPSHOT, 'utf-8')) : {};
const answers = new Map<string, string>();

describe('answers without links', () => {
  for (const c of CALLS) {
    it(`${c.id}: no clones under the clone root, answer is the one recorded before the change`, async () => {
      const t = await run(c, emptyRoot);
      if (UPDATE) { snapshot[c.id] = t; return; }
      assert.equal(t, snapshot[c.id]);
    });
  }
  it('stores the snapshot under UPDATE_SNAPSHOTS=1', () => {
    if (!UPDATE) return;
    mkdirSync(join(SNAPSHOT, '..'), { recursive: true });
    writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 2) + '\n');
  });
});

describe('answers with links', { skip: UPDATE }, () => {
  for (const c of CALLS) {
    it(`${c.id}: differs from the recorded answer by added link lines only`, async () => {
      const t = await run(c, ws);
      answers.set(c.id, t);
      assert.equal(stripLinks(t), snapshot[c.id]);
      assert.ok(linkLines(t).length > 0, 'no link line');
      assert.doesNotMatch(t, /SECRET|x-access-token/);
    });
  }

  const ORDERS_AT = `https://github.com/Acme/orders-svc/blob/${INDEXED}`;
  const WEB_AT = () => `https://github.com/Acme/web.app/blob/${webHead}`;
  /** The link lines directly after the line that contains `needle`. */
  const under = (id: string, needle: string): string[] => {
    const lines = answers.get(id)!.split('\n');
    const i = lines.findIndex((l) => l.includes(needle));
    assert.ok(i >= 0, `${id}: no line with ${needle}`);
    const out: string[] = [];
    for (let j = i + 1; LINK.test(lines[j] ?? ''); j++) out.push(lines[j]);
    return out;
  };

  it('get_repo_graph: entities and both ends of an edge, at the indexed commit; a package has none', () => {
    assert.deepEqual(under('get_repo_graph', '- `src/server.ts::getOrderById` (function)'), [`${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('get_repo_graph', '- `src/pipeline/chainA.ts::startPipeline` → `src/pipeline/chainB.ts::stepTwo`'),
      [`${ORDERS_AT}/src/pipeline/chainA.ts`, `${ORDERS_AT}/src/pipeline/chainB.ts`]);
    // Same file on both ends: one line.
    assert.deepEqual(under('get_repo_graph', '- `src/checkout.ts` → `src/refunds.ts` (imports)'), [`${ORDERS_AT}/src/checkout.ts`, `${ORDERS_AT}/src/refunds.ts`]);
    assert.deepEqual(under('get_repo_graph', '- `pkg::@o/core` (package)'), []);
  });

  it('get_cross_repo_edges: endpoints in files the graph knows; env, package and non-GitHub endpoints have none', () => {
    assert.deepEqual(under('get_cross_repo_edges', 'web-app → orders-svc (http)'), [`${WEB_AT()}/src/api/orders.ts`, `${ORDERS_AT}/src/server.ts`]);
    // analytics-py is a GitLab clone: only the orders-svc end is linked.
    assert.deepEqual(under('get_cross_repo_edges', 'analytics-py ↔ orders-svc (event-schema)'), [`${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('get_cross_repo_edges', 'orders-svc ↔ web-app (env-var)'), []);
    assert.deepEqual(under('get_cross_repo_edges', 'mono: @m/a → @m/b'), []);
  });

  it('find_callers / find_dependencies: a link under each entity', () => {
    assert.deepEqual(under('find_callers', '- `orders-svc::src/checkout.ts::checkoutHandler`'), [`${ORDERS_AT}/src/checkout.ts`]);
    assert.deepEqual(under('find_dependencies', '- `orders-svc::src/refunds.ts::refund`'), [`${ORDERS_AT}/src/refunds.ts`]);
    // The queried entity, the other end of every edge, is linked too: under the title.
    assert.deepEqual(under('find_callers', '# Callers of "getOrderById"'), [`${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('find_dependencies', '# Dependencies of "checkoutHandler"'), [`${ORDERS_AT}/src/checkout.ts`]);
    for (const id of ['find_callers', 'find_dependencies']) {
      assert.equal(linkLines(answers.get(id)!).length, (answers.get(id)!.match(/^- `/gm) ?? []).length + 1, id);
    }
  });

  it('impact_analysis: scope, endpoints (a pending repo is linked at its HEAD) and dependent edges', () => {
    assert.deepEqual(under('impact_analysis', '- `orders-svc::src/server.ts::getOrderById`'), [`${ORDERS_AT}/src/server.ts`]);
    const edge = under('impact_analysis', '- `orders-svc::src/checkout.ts::checkoutHandler` → `orders-svc::src/server.ts::getOrderById`');
    assert.deepEqual(edge, [`${ORDERS_AT}/src/checkout.ts`, `${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('impact_analysis', '- `orders-svc::src/server.ts::/api/orders/:param`'), [`${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('impact_analysis', '- `web-app::src/api/orders.ts::/api/orders/:param` → '), [`${WEB_AT()}/src/api/orders.ts`, `${ORDERS_AT}/src/server.ts`]);
    // analytics-py is a GitLab clone: only the orders-svc end is linked.
    assert.deepEqual(under('impact_analysis', '- `analytics-py::consumer.py::order-created` ↔ '), [`${ORDERS_AT}/src/server.ts`]);
  });

  it('trace_path: the path and the reachable nodes', () => {
    assert.deepEqual(under('trace_path path', '- `orders-svc::src/pipeline/chainB.ts::stepTwo`'), [`${ORDERS_AT}/src/pipeline/chainB.ts`]);
    assert.deepEqual(under('trace_path reachable', '(orders-svc::src/checkout.ts::checkoutHandler)'), [`${ORDERS_AT}/src/checkout.ts`]);
  });

  it('find_dead_code: the entity file', () => {
    assert.deepEqual(under('find_dead_code', '`publishOrderCreated` (function) — src/server.ts'), [`${ORDERS_AT}/src/server.ts`]);
  });

  it('get_architecture: entry points the graph has a source file for', () => {
    assert.deepEqual(under('get_architecture', '**Entry points:**'), [`${ORDERS_AT}/src/server.ts`]);
  });

  it('search_graph: a link under each match, a module included, per repo clone', () => {
    assert.deepEqual(under('search_graph', '`fetchOrder`'), [`${WEB_AT()}/src/api/orders.ts`]);
    assert.deepEqual(under('search_graph', '`consume`'), []);
    assert.deepEqual(under('search_graph modules', '`server.ts` (module'), [`${ORDERS_AT}/src/server.ts`]);
  });

  it('detect_changes: a new file at HEAD, changed and deleted ones and entities at the indexed commit', () => {
    const head = git(orders(), 'rev-parse', 'HEAD');
    assert.equal(head, headSha);
    const t = answers.get('detect_changes')!;
    assert.deepEqual(under('detect_changes', '- src/added.ts'), [`https://github.com/Acme/orders-svc/blob/${headSha}/src/added.ts`]);
    assert.deepEqual(under('detect_changes', '- src/server.ts'), [`${ORDERS_AT}/src/server.ts`]);
    assert.deepEqual(under('detect_changes', '- src/refunds.ts'), [`${ORDERS_AT}/src/refunds.ts`]);
    assert.deepEqual(under('detect_changes', '- `orders-svc::src/server.ts::getOrderById`'), [`${ORDERS_AT}/src/server.ts`]);
    assert.ok(t.includes('## Dependents'));
  });

  it('a repo whose clone is not on GitHub, or is missing, gets no links', async () => {
    const t = await run({ id: 'x', tool: 'find_callers', args: { function: 'consume' } }, ws);
    assert.doesNotMatch(t, /https:\/\//);
    const t2 = await run({ id: 'y', tool: 'find_dependencies', args: { function: 'consume' } }, ws);
    assert.doesNotMatch(t2, /https:\/\//);
  });
});
