/**
 * grep_code's concurrency limit holds for the cluster's worker pool, not per
 * worker (CODE_SEARCH_GREP_CONCURRENCY greps "per worker pool"):
 * the real server with CODE_SEARCH_WORKERS=4 over HTTP, and a scripted
 * zoekt-webserver (grpc-js) that holds every search until the test lets go.
 * Needs no Zoekt binaries.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Server, ServerCredentials, type ServerUnaryCall, type sendUnaryData } from '@grpc/grpc-js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { BIN, tmp, baseEnv, spawnProc, getJson, waitFor, exitWithin, type Proc } from './_harness.js';
import { freePort, pb } from './_zoekt.js';

/** Holds each Search until `release()`; counts searches running at once and the client channels they came from. */
class HoldingZoekt {
  private server: Server | null = null;
  private held: Array<() => void> = [];
  private open = false;
  inFlight = 0;
  maxInFlight = 0;
  searches = 0;
  peers = new Set<string>();
  constructor(readonly port: number) {}

  async start(): Promise<void> {
    const s = new Server();
    const answer = (cb: sendUnaryData<Buffer>) => cb(null, pb.searchResponse({}, [pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\n', 1, [[1, 1]]]])]));
    s.register('/zoekt.webserver.v1.WebserverService/Search', (call: ServerUnaryCall<Buffer, Buffer>, cb: sendUnaryData<Buffer>) => {
      this.searches++;
      this.peers.add(call.getPeer());
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      let done = false;
      const finish = () => { if (!done) { done = true; this.inFlight--; answer(cb); } };
      call.on('cancelled', () => { if (!done) { done = true; this.inFlight--; } });
      if (this.open) finish();
      else this.held.push(finish);
    }, (b: Buffer) => b, (b: Buffer) => b, 'unary');
    s.register('/zoekt.webserver.v1.WebserverService/List', (_call: ServerUnaryCall<Buffer, Buffer>, cb: sendUnaryData<Buffer>) => {
      cb(null, pb.listResponse([['github.com/acme/alpha', '/data/sources/alpha']]));
    }, (b: Buffer) => b, (b: Buffer) => b, 'unary');
    await new Promise<void>((res, rej) => s.bindAsync(`127.0.0.1:${this.port}`, ServerCredentials.createInsecure(), (e) => (e ? rej(e) : res())));
    this.server = s;
  }
  /** Answers every held search, and every later one at once (or holds them again: open = false). */
  release(open = true): void {
    this.open = open;
    for (const f of this.held.splice(0)) f();
  }
  stop(): void { this.server?.forceShutdown(); }
}

async function grepCall(base: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const client = new Client({ name: 'grep-pool-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  try {
    const r = await client.callTool({ name: 'grep_code', arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0].text, isError: r.isError === true };
  } finally {
    await client.close();
  }
}

describe('grep_code concurrency across a worker pool (CODE_SEARCH_WORKERS=4)', () => {
  let root: string;
  let fake: HoldingZoekt;
  let proc: Proc;
  let base: string;

  before(async () => {
    root = tmp('cs-grep-pool-');
    fake = new HoldingZoekt(await freePort());
    await fake.start();
    mkdirSync(join(root, 'sources', 'alpha'), { recursive: true }); // the clone of the repo the scripted answer names
    mkdirSync(join(root, 'zoekt-index'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawnProc(BIN.mcp, ['--serve', '--port', String(port)], baseEnv({
      home: join(root, 'home'),
      dataDir: join(root, 'data'),
      extra: {
        CODE_SEARCH_WORKERS: '4',
        CODE_SEARCH_FILE_TOOLS: '1',
        CODE_SEARCH_SOURCES_DIR: join(root, 'sources'),
        CODE_SEARCH_ZOEKT_INDEX_DIR: join(root, 'zoekt-index'),
        CODE_SEARCH_ZOEKT_ADDR: `127.0.0.1:${fake.port}`,
        CODE_SEARCH_GREP_CONCURRENCY: '2',
      },
    }));
    await waitFor(async () => (await getJson(`${base}/health`).catch(() => ({ status: 0 }))).status === 200, 20_000, `health\n${proc.stderr()}`);
    await waitFor(async () => ((await getJson(`${base}/admin/api/status`)).body.workers ?? []).length === 4, 20_000, `4 workers\n${proc.stderr()}`);
  });

  after(async () => {
    fake?.stop();
    proc?.child.kill('SIGTERM');
    if (proc) await exitWithin(proc, 5_000);
    rmSync(root, { recursive: true, force: true });
  });

  it('runs at most CODE_SEARCH_GREP_CONCURRENCY greps across all workers, queues 16, and tells the rest busy', async () => {
    const N = 24; // 2 running + 16 waiting + 6 busy, whichever workers they land on
    const calls = Array.from({ length: N }, () => grepCall(base, { pattern: 'x', mode: 'files' }));
    const settled: Array<{ text: string; isError: boolean }> = [];
    for (const c of calls) void c.then((r) => settled.push(r), (e) => settled.push({ text: String(e), isError: true }));
    await waitFor(() => settled.length >= N - 2 - 16, 30_000, `${N - 18} busy answers (got ${settled.length})\n${proc.stderr()}`);
    await new Promise((r) => setTimeout(r, 300)); // nothing else may come back while 2 searches are held
    assert.equal(settled.length, 6, settled.map((s) => s.text).join('\n'));
    for (const s of settled) assert.equal(s.text, 'grep_code: Busy: 2 greps are running and 16 are waiting. Retry shortly.');
    assert.equal(fake.inFlight, 2, 'searches running at Zoekt');
    fake.release();
    const all = await Promise.all(calls);
    const okCount = all.filter((r) => !r.isError).length;
    assert.equal(okCount, 18, all.map((r) => r.text).join('\n'));
    for (const r of all.filter((x) => !x.isError)) assert.match(r.text, /^Found 1 match in 1 file across 1 repo for "x"/);
    assert.equal(fake.maxInFlight, 2, 'never more than CODE_SEARCH_GREP_CONCURRENCY searches at once, pool-wide');
    assert.equal(fake.searches, 18);
    assert.ok(fake.peers.size >= 2, `the searches came from ${fake.peers.size} worker channel(s): the limit was not tested across workers`);
  });

  // A 2026-07-28 (modern) client aborts its HTTP request when it cancels; a
  // legacy one only POSTs notifications/cancelled, which a stateless server
  // cannot match to the request (another exchange, maybe another worker).
  it('a client that goes away (closes its HTTP request) cancels its running grep at Zoekt and frees its slot', async () => {
    fake.release(false);
    const client = new Client({ name: 'grep-pool-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    assert.equal(client.getProtocolEra(), 'modern');
    const ctrl = new AbortController();
    const pending = client.callTool({ name: 'grep_code', arguments: { pattern: 'x' } }, { signal: ctrl.signal });
    void pending.catch(() => {});
    await waitFor(() => fake.inFlight === 1, 10_000, 'the search reached Zoekt');
    const before = fake.searches;
    ctrl.abort();
    await waitFor(() => fake.inFlight === 0, 10_000, `the search was not cancelled at Zoekt after the client left\n${proc.stderr()}`);
    await client.close().catch(() => {});
    fake.release(true);
    // Its slot comes back (after CANCEL_DRAIN_MS): CODE_SEARCH_GREP_CONCURRENCY (2) greps both answer.
    const two = await Promise.all([grepCall(base, { pattern: 'x' }), grepCall(base, { pattern: 'x' })]);
    for (const r of two) assert.match(r.text, /^Found 1 match/, r.text);
    assert.equal(fake.searches, before + 2);
  });

  it('a legacy-era exchange whose connection drops cancels its running grep too', async () => {
    fake.release(false);
    const ctrl = new AbortController();
    const pending = fetch(`${base}/mcp`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'grep_code', arguments: { pattern: 'x' } } }),
    });
    void pending.catch(() => {});
    await waitFor(() => fake.inFlight === 1, 10_000, `the search reached Zoekt\n${proc.stderr()}`);
    ctrl.abort();
    await waitFor(() => fake.inFlight === 0, 10_000, `the search was not cancelled at Zoekt after the connection dropped\n${proc.stderr()}`);
    fake.release(true);
  });

  it('frees the slots of workers that exit', async () => {
    fake.release(false);
    const held = [grepCall(base, { pattern: 'x' }), grepCall(base, { pattern: 'x' })];
    for (const h of held) void h.catch(() => {});
    await waitFor(() => fake.inFlight === 2, 10_000, 'two held searches');
    for (const w of (await getJson(`${base}/admin/api/status`)).body.workers as Array<{ pid: number }>) {
      try { process.kill(w.pid, 'SIGKILL'); } catch { /* gone */ }
    }
    await waitFor(() => fake.inFlight === 0, 10_000, 'held searches cancelled');
    await waitFor(async () => {
      const r = await getJson(`${base}/health`).catch(() => ({ status: 0 }));
      return r.status === 200;
    }, 20_000, `health after respawn\n${proc.stderr()}`);
    fake.release(true);
    const t0 = Date.now();
    const after = await Promise.all([grepCall(base, { pattern: 'x' }), grepCall(base, { pattern: 'x' })]);
    for (const r of after) assert.match(r.text, /^Found 1 match/, r.text);
    assert.ok(Date.now() - t0 < 5_000, `waited ${Date.now() - t0} ms for slots the dead workers held`);
  });
});
