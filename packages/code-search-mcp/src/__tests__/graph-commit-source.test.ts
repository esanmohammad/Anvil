/**
 * With CODE_SEARCH_SIDE_INDEX=1 the graph tools take each repo's commit
 * from the graph's own `repo_commits` (never behind the semantic index), not
 * from index_meta.json. With the flag off, or for a repo the graph has no
 * commit for, they use index_meta.json as before.
 *
 * Fixture: orders-svc has two commits c1, c2 (HEAD); index_meta says c1, the
 * graph says c2. web-app is a clone with no graph commit and no usable index_meta.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createSystemGraphSqliteWriter, invalidateRetriever, type GraphifyOutput } from '@esankhan3/anvil-knowledge-core';

import { handleGraphTool } from '../tools/graph.js';
import { graphCommits } from '../tools/graph-links.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { resetServerConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const PROJECT = 'gcs';
const stash: Record<string, string | undefined> = {};
let tmp = '';
let ws = '';
let c1 = '';
let c2 = '';
let webHead = '';

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: ws, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const text = (r: any): string => r?.content?.[0]?.text ?? '';
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
const mod = (file: string) => ({ id: file, label: file, type: 'module', file });
const G = (file: string): GraphifyOutput => ({ nodes: [mod(file)], links: [] });

function withFlag<T>(v: string | undefined, body: () => Promise<T>): Promise<T> {
  const prev = process.env.CODE_SEARCH_SIDE_INDEX;
  if (v === undefined) delete process.env.CODE_SEARCH_SIDE_INDEX; else process.env.CODE_SEARCH_SIDE_INDEX = v;
  return body().finally(() => { if (prev === undefined) delete process.env.CODE_SEARCH_SIDE_INDEX; else process.env.CODE_SEARCH_SIDE_INDEX = prev; });
}

before(async () => {
  for (const k of ['CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR']) stash[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), 'cs-gcs-'));
  ws = mkdtempSync(join(tmpdir(), 'cs-gcs-ws-'));
  process.env.CODE_SEARCH_DATA_DIR = tmp;
  process.env.CODE_SEARCH_SOURCES_DIR = ws;
  resetServerConfig();

  const clone = (name: string, origin: string): string => {
    const dir = join(ws, name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), `export const a = '${name}';\n`); // distinct trees: distinct commits
    git(dir, 'init', '-q');
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'one');
    return git(dir, 'rev-parse', 'HEAD');
  };
  c1 = clone('orders-svc', 'https://github.com/Acme/orders-svc.git');
  writeFileSync(join(ws, 'orders-svc', 'src', 'a.ts'), 'export const a = 2;\n');
  git(join(ws, 'orders-svc'), 'commit', '-qam', 'two');
  c2 = git(join(ws, 'orders-svc'), 'rev-parse', 'HEAD');
  webHead = clone('web-app', 'https://github.com/Acme/web-app.git');

  const kb = join(tmp, PROJECT);
  mkdirSync(join(kb, 'orders-svc'), { recursive: true });
  mkdirSync(join(kb, 'web-app'), { recursive: true });
  const w = await createSystemGraphSqliteWriter(kb);
  assert.ok(w, 'no sqlite driver');
  w.addRepoGraph('orders-svc', G('src/a.ts'));
  w.addRepoGraph('web-app', G('src/a.ts'));
  w.setRepoCommits(new Map([['orders-svc', c2.toUpperCase()]])); // stored as given; readers lower-case it
  w.finalize();
  writeFileSync(join(kb, 'orders-svc', 'index_meta.json'), JSON.stringify({ lastIndexedSha: c1, embeddingProvider: 'openai' }));
  writeFileSync(join(kb, 'web-app', 'index_meta.json'), JSON.stringify({ lastIndexedSha: 'cd'.repeat(20), embeddingProvider: 'pending' }));
});

after(async () => {
  await invalidateRetriever();
  clearRepoIdentityCache();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
  for (const [k, v] of Object.entries(stash)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetServerConfig();
});

const blob = (repo: string, sha: string) => `https://github.com/Acme/${repo}/blob/${sha}/src/a.ts`;

describe('graph commit source', () => {
  it('graphCommits: empty with the flag off; with it on, the graph rows, validated and lower-cased', async () => {
    await withFlag(undefined, async () => assert.equal((await graphCommits(ctx(), ['orders-svc'])).size, 0));
    await withFlag('0', async () => assert.equal((await graphCommits(ctx(), ['orders-svc'])).size, 0));
    await withFlag('1', async () => {
      assert.deepEqual([...await graphCommits(ctx(), ['orders-svc', 'web-app', 'nope'])], [['orders-svc', c2]]);
    });
  });

  it('permalinks: flag off uses index_meta; flag on uses the graph commit, and a repo without one falls back', async () => {
    const call = () => handleGraphTool('search_graph', { type: 'module' }, ctx()).then(text);
    const off = await withFlag(undefined, call);
    assert.ok(off.includes(blob('orders-svc', c1)), off);
    assert.ok(!off.includes(c2), 'flag off never names the graph commit');
    const on = await withFlag('1', call);
    assert.ok(on.includes(blob('orders-svc', c2)), on);
    assert.ok(!on.includes(c1), 'flag on does not use index_meta for a repo the graph has a commit for');
    // web-app: no graph commit, index_meta pending: the clone's HEAD, as with the flag off.
    assert.ok(on.includes(blob('web-app', webHead)), on);
    assert.ok(off.includes(blob('web-app', webHead)), off);
  });

  it('detect_changes: the default base is the graph commit with the flag on, the indexed commit with it off', async () => {
    const call = () => handleGraphTool('detect_changes', { repo: 'orders-svc' }, ctx()).then(text);
    const off = await withFlag(undefined, call);
    assert.ok(off.includes(`Changes since ${c1.slice(0, 7)}`) || off.includes(c1.slice(0, 7)), off);
    const on = await withFlag('1', call);
    assert.match(on, new RegExp(`No source changes since ${c2.slice(0, 7)}`), on);
  });

  it('an explicit baseSha is never overridden', async () => {
    const t = await withFlag('1', () => handleGraphTool('detect_changes', { repo: 'orders-svc', baseSha: c1 }, ctx()).then(text));
    assert.ok(t.includes(c1.slice(0, 7)), t);
  });
});
