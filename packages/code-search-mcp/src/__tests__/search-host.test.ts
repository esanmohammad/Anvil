/**
 * Search host in cluster mode (CODE_SEARCH_WORKERS=2, CODE_SEARCH_SEARCH_HOST=1;
 * search-host plan §4.9 3/4): the primary runs the host, the workers search
 * through it, index runs still write locally, the host moves to each new
 * index, status and metrics show it, and a host killed during a search is
 * restarted while the search waits for it and succeeds. The host alone gets
 * MALLOC_ARENA_MAX=8 and CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES as its cache
 * budget; the primary, the workers and the index child keep theirs.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  BIN, tmp, makeWorkspace, baseEnv, spawnProc, getJson, waitFor, exitWithin, startFakeEmbedder, type FakeEmbedder, type Proc,
} from './_harness.js';

const BASE = 'http://127.0.0.1:47408';

let root: string;
let ws: string;
let embedder: FakeEmbedder;
let p: Proc;
let mcp: Client;

const status = async () => (await getJson(`${BASE}/admin/api/status`)).body;

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await mcp.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  const text = res.content.map((c) => c.text).join('\n');
  assert.ok(!res.isError, `${name} failed: ${text}`);
  return text;
}

/** `name` in a process's environment as the OS shows it; null when unset. */
function envVar(pid: number, name: string): string | null {
  const env = process.platform === 'linux'
    ? readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    : execFileSync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).split(/\s+/);
  const hit = env.find((kv) => kv.startsWith(`${name}=`));
  return hit === undefined ? null : hit.slice(name.length + 1);
}

/** Pids of the children of `ppid` whose command line matches `cmd`. */
function childPids(ppid: number, cmd: RegExp): number[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => !!m && Number(m[2]) === ppid && cmd.test(m[3]))
    .map((m) => Number(m[1]));
}

/** The host's query count once the primary's stats poll shows at least `n`. */
async function hostQueriesAtLeast(n: number): Promise<number> {
  let q = -1;
  await waitFor(async () => (q = (await status()).searchHost?.stats?.queries ?? -1) >= n, 15_000, `host stats queries >= ${n} (last ${q})`);
  return q;
}

before(async () => {
  root = tmp('cs-sh-');
  ws = makeWorkspace(root);
  // Slow embeddings, so a search is still waiting for its query vector when
  // the crash test kills the host.
  embedder = await startFakeEmbedder(47407, { delayMs: 1500 });
  const env = baseEnv({
    home: join(root, 'home'),
    dataDir: join(root, 'data'),
    embedderUrl: embedder.url,
    extra: {
      CODE_SEARCH_WORKERS: '2', CODE_SEARCH_SEARCH_HOST: '1',
      CODE_SEARCH_STORAGE_CACHE_MAX_BYTES: '33554432', CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES: '67108864',
    },
  });
  delete env.MALLOC_ARENA_MAX; // the host's default applies
  p = spawnProc(BIN.mcp, ['--serve', '--port', '47408'], env);
  await waitFor(async () => (await getJson(`${BASE}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
  await waitFor(() => (p.stderr().match(/Server running for/g) ?? []).length >= 2, 20_000, 'two workers');
  await waitFor(() => /Search host \d+ serving the workers' searches/.test(p.stderr()), 20_000, `the search host\n${p.stderr()}`);
  const indexed = await getJson(`${BASE}/index`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: ws }),
  });
  // The index child writes LanceDB itself: had it the workers' socket, its
  // store would refuse every write and the run would fail.
  assert.equal(indexed.status, 200, `${JSON.stringify(indexed.body)}\n${p.stderr()}`);
  await waitFor(() => (p.stderr().match(/Search warmed after reindex/g) ?? []).length >= 2, 30_000, `both workers to warm\n${p.stderr()}`);
  mcp = new Client({ name: 'search-host-test', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
});

after(async () => {
  await mcp?.close().catch(() => {});
  if (p) {
    p.child.kill('SIGTERM');
    await exitWithin(p, 5_000);
  }
  await embedder?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('search host (cluster)', () => {
  it('the primary runs it on a 0600 socket named after its pid', () => {
    const socket = join(tmpdir(), `csm-search-${p.child.pid}.sock`);
    assert.ok(statSync(socket).isSocket(), socket);
    assert.equal(statSync(socket).mode & 0o777, 0o600);
  });

  it('serves search_code, search_exact, get_code_snippet, find_dead_code and index_status through the host', async () => {
    const before = await hostQueriesAtLeast(0);
    assert.match(await call('search_code', { query: 'createOrder' }), /createOrder/);
    assert.match(await call('search_exact', { query: 'chargeOrder' }), /chargeOrder/);
    assert.match(await call('get_code_snippet', { repo: 'orders', file: 'src/orders.ts', entity: 'createOrder' }), /return \{ id, status: "new" \}/);
    assert.match(await call('find_dead_code', { repo: 'orders' }), /Dead code in orders|No zero-caller entities/);
    assert.match(await call('index_status'), /\*\*Chunks:\*\* [1-9]/);
    await hostQueriesAtLeast(before + 5);
  });

  it('shows the host and every worker in status and metrics', async () => {
    const s = await status();
    assert.equal(s.searchHost.up, true);
    assert.equal(s.searchHost.restarts, 0);
    assert.ok(s.searchHost.pid > 0);
    const st = s.searchHost.stats;
    assert.equal(st.pid, s.searchHost.pid);
    assert.ok(st.memory.rss > 0);
    assert.ok(st.cache.sizeBytes > 0, 'the LanceDB cache holds something after searches');
    assert.equal(st.cache.maxBytes, 67108864, 'CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES, not the shared 32 MiB');
    assert.equal(st.mallocArenaMax, '8');
    assert.deepEqual(st.limits, { queries: 32, vectorQueries: 8 });
    assert.equal(st.tables[0].project, 'default');
    assert.ok(['p50', 'p95', 'max'].every((k) => typeof st.queueWaitMs[k] === 'number'));
    assert.equal(s.workers.length, 2);
    assert.ok(s.workers.every((w: { rss: number }) => w.rss > 0));
    const metrics = await (await fetch(`${BASE}/metrics`)).text();
    assert.match(metrics, /^code_search_search_host_up 1$/m);
    assert.match(metrics, /^code_search_search_host_restarts 0$/m);
    assert.match(metrics, /^code_search_search_host_cache_bytes [1-9]\d*$/m);
    assert.match(metrics, /^code_search_search_host_rss_bytes [1-9]\d*$/m);
    assert.match(metrics, /^code_search_search_host_queue_wait_seconds\{quantile="0.95"\} /m);
  });

  it('gives MALLOC_ARENA_MAX=8 to the host alone: not the primary or the workers', async () => {
    const s = await status();
    assert.equal(envVar(s.searchHost.pid, 'MALLOC_ARENA_MAX'), '8');
    assert.equal(envVar(p.child.pid!, 'MALLOC_ARENA_MAX'), null);
    assert.equal(s.workers.length, 2);
    for (const w of s.workers) assert.equal(envVar(w.pid, 'MALLOC_ARENA_MAX'), null, `worker ${w.pid}`);
  });

  it('moves to the new index after a run (the index child without the host\'s arena cap)', async () => {
    writeFileSync(join(ws, 'billing', 'src', 'refund.ts'), 'export function refundInvoiceTotal(id: string) {\n  return id;\n}\n');
    execFileSync('git', ['add', '-A'], { cwd: join(ws, 'billing') });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'refund file'], { cwd: join(ws, 'billing') });
    const version = (await status()).searchHost.stats.tables[0].version;
    const warmed = (p.stderr().match(/Search warmed after reindex/g) ?? []).length;
    const indexing = getJson(`${BASE}/index`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: ws }),
    });
    // The run embeds the new file (1.5 s), so its process is there to look at.
    let indexChild: number | undefined;
    await waitFor(() => (indexChild = childPids(p.child.pid!, /index-child\.js/)[0]) !== undefined, 10_000, 'the index child');
    assert.equal(envVar(indexChild!, 'MALLOC_ARENA_MAX'), null);
    const res = await indexing;
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await waitFor(() => (p.stderr().match(/Search warmed after reindex/g) ?? []).length >= warmed + 2, 30_000, 'both workers to warm');
    assert.match(p.stderr(), /search host: "default" now at version \d+ \(refresh\)/);
    assert.match(await call('search_exact', { query: 'refundInvoiceTotal' }), /refundInvoiceTotal/);
    await waitFor(async () => (await status()).searchHost.stats.tables[0].version > version, 15_000, 'the new version in status');
  });

  it('restarts a host killed during a search; the search waits for it and succeeds', async () => {
    const pid: number = (await status()).searchHost.pid;
    const search = call('search_code', { query: 'charge a billing order in cents' });
    await new Promise((r) => setTimeout(r, 300)); // the search waits for its query embedding
    process.kill(pid, 'SIGKILL'); // what the out-of-memory killer does
    assert.match(await search, /chargeOrder/);
    await waitFor(async () => {
      const s = (await status()).searchHost;
      return s.up && s.restarts === 1 && s.pid !== pid;
    }, 20_000, `the restarted host in status\n${p.stderr()}`);
    assert.match(p.stderr(), new RegExp(`Search host ${pid} exited \\(SIGKILL\\) — restarting in 1s`));
    assert.match(await call('search_exact', { query: 'createOrder' }), /createOrder/);
    await waitFor(async () => (await status()).searchHost.stats?.queries > 0, 15_000, 'the restarted host to have served queries');
    const metrics = await (await fetch(`${BASE}/metrics`)).text();
    assert.match(metrics, /^code_search_search_host_restarts 1$/m);
  });

  it('restarts a host that stops answering without exiting; a search waiting on it succeeds', async () => {
    const before = (await status()).searchHost;
    process.kill(before.pid, 'SIGSTOP'); // alive but answering nothing: a hung host
    try {
      assert.match(await call('search_exact', { query: 'chargeOrder' }), /chargeOrder/);
      await waitFor(async () => {
        const s = (await status()).searchHost;
        return s.up && s.restarts === before.restarts + 1 && s.pid !== before.pid;
      }, 20_000, `the restarted host in status\n${p.stderr()}`);
      assert.match(p.stderr(), new RegExp(`Search host ${before.pid} answered none of the last 3 stats requests`));
    } finally {
      try { process.kill(before.pid, 'SIGKILL'); } catch { /* the primary killed it */ }
    }
  });
});
