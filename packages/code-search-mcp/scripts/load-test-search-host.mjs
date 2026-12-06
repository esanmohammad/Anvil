#!/usr/bin/env node
/**
 * Search-host load test (search-host plan §4.8 and §3 A1). Not part of
 * `npm test`: it builds an org-scale-shaped index and runs a real cluster
 * server against it for minutes.
 *
 *   node scripts/load-test-search-host.mjs build <dataDir> [--rows 200000] [--dim 1536]
 *        [--rows-per-partition 1500] [--repos 300]
 *   node scripts/load-test-search-host.mjs run <dataDir> [--modes off,on,on-arena4,on-cache2x]
 *        [--ns 1,4,8,16,32] [--workers 4] [--cache-bytes 209715200] [--port 47412]
 *
 * build: project `default` under <dataDir>: synthetic code chunks (camelCase
 * identifiers, comments, statements) with clustered vectors, written through
 * VectorStore with the FTS and scalar indexes it creates, then an IVF_FLAT
 * index of ~rows-per-partition rows per partition (production: ~1,573), and
 * the readiness blobs. nprobes is ~11% of the partitions (production: 150 of
 * 1,373). The cache budget defaults to 200 MB: its index part holds ~12% of
 * the vector index, about one query's partitions, as 2 GiB does in production.
 *
 * run: for each mode, `code-search-mcp --serve` in cluster mode (--workers),
 * a warm-up, then for each N: N MCP clients send search_code requests (each
 * waits for its answer before sending the next) until max(250, 20·N) have
 * completed or failed. Per N: the latency p50/p95/p99 of the requests that
 * succeeded (none succeeded: "—"), the errors, the host's queue wait (its last
 * 1000 queries ≈ this round's), and the peak and end RSS of the workers plus
 * the host (sampled every 250 ms).
 *   off         CODE_SEARCH_SEARCH_HOST unset: every worker opens LanceDB
 *   on          CODE_SEARCH_SEARCH_HOST=1 as shipped (the host alone gets
 *               MALLOC_ARENA_MAX=4)
 *   on-arenaK   as `on`, with MALLOC_ARENA_MAX=K set on the whole server
 *               (the host included)
 *   on-cache2x  as `on`, with CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES at twice
 *               the per-process budget (the VM: 4 GiB host, 2 GiB per worker)
 * MALLOC_ARENA_MAX only matters on glibc (Linux); with the host on, the
 * workers do no LanceDB reads. Acceptance (plan §4.8): p95(on) ≤ p95(off) +
 * 50 ms for N ≤ 16, and lower total RSS.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cpus, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(PKG, 'dist', 'index.js');
const PROJECT = 'default';

// ── args ────────────────────────────────────────────────────────────────────

const [cmd, dataDir, ...rest] = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : dflt;
};
if (!['build', 'run'].includes(cmd) || !dataDir) {
  console.error('usage: load-test-search-host.mjs build|run <dataDir> [options] (see the header)');
  process.exit(2);
}

// ── deterministic synthetic data ────────────────────────────────────────────

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussian = (rand) => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());

const SYLLABLES = ['ac', 'bo', 'cal', 'del', 'en', 'fo', 'gra', 'hub', 'in', 'jet', 'ka', 'lo', 'man', 'nu', 'or', 'pi',
  'quo', 'ra', 'sen', 'tor', 'ul', 'ver', 'wex', 'yo', 'zan', 'tic', 'pro', 'mer', 'lin', 'dat', 'sto', 'que'];
const VERBS = ['get', 'set', 'fetch', 'load', 'save', 'parse', 'build', 'create', 'update', 'delete', 'find', 'handle',
  'validate', 'render', 'send', 'resolve', 'map', 'sync', 'merge', 'compute', 'format', 'apply', 'check', 'emit'];

function vocabulary(size) {
  const rand = prng(7);
  const words = new Set();
  while (words.size < size) {
    const n = 2 + Math.floor(rand() * 2);
    words.add(Array.from({ length: n }, () => SYLLABLES[Math.floor(rand() * SYLLABLES.length)]).join(''));
  }
  return [...words];
}
const VOCAB = vocabulary(4000);
const cap = (w) => w[0].toUpperCase() + w.slice(1);
/** Skewed pick: common words recur, as in code. */
const word = (rand) => VOCAB[Math.floor(rand() ** 2.2 * VOCAB.length)];
const sentence = (rand, n) => Array.from({ length: n }, () => word(rand)).join(' ');
const ident = (rand) => `${VERBS[Math.floor(rand() * VERBS.length)]}${cap(word(rand))}${rand() < 0.6 ? cap(word(rand)) : ''}`;

/** Cluster centres of the vectors (rows and query vectors alike). */
function centres(count, dim) {
  const rand = prng(1234);
  return Array.from({ length: count }, () => Float32Array.from({ length: dim }, () => gaussian(rand)));
}

function vectorNear(centre, rand, spread = 0.6) {
  const v = new Array(centre.length);
  for (let i = 0; i < centre.length; i++) v[i] = centre[i] + gaussian(rand) * spread;
  return v;
}

function chunk(i, rand, cs, repos) {
  const repo = `repo-${String(i % repos).padStart(3, '0')}`;
  const file = `src/${word(rand)}/${word(rand)}${cap(word(rand))}.ts`;
  const name = ident(rand);
  const lines = [`export async function ${name}(${word(rand)}: ${cap(word(rand))}, ${word(rand)}Id: string) {`,
    `  // ${sentence(rand, 8 + Math.floor(rand() * 8))}`];
  const statements = 3 + Math.floor(rand() * 9);
  for (let s = 0; s < statements; s++) {
    const a = `${word(rand)}${cap(word(rand))}`;
    lines.push(rand() < 0.3
      ? `  if (!${a}) throw new Error('${sentence(rand, 4 + Math.floor(rand() * 4))}');`
      : `  const ${a} = await ${ident(rand)}(${word(rand)}, '${word(rand)}');`);
  }
  lines.push(`  return ${ident(rand)}(${word(rand)}Id);`, '}');
  const content = lines.join('\n');
  const prefix = `// ${repo} ${file}`;
  return {
    id: `c${i}`, filePath: file, repoName: repo, project: PROJECT, startLine: 1 + (i % 400), endLine: 20 + (i % 400),
    content, contextPrefix: prefix, contextualizedContent: `${prefix}\n${content}`, language: 'typescript',
    entityType: 'function', entityName: name, tokens: Math.round(content.length / 4), imports: [], exports: [],
    embedding: vectorNear(cs[Math.floor(rand() * cs.length)], rand),
  };
}

// ── build ───────────────────────────────────────────────────────────────────

async function build() {
  const rows = Number(opt('rows', 200_000));
  const dim = Number(opt('dim', 1536));
  const perPartition = Number(opt('rows-per-partition', 1500));
  const repos = Number(opt('repos', 300));
  const partitions = Math.max(1, Math.round(rows / perPartition));
  const base = join(dataDir, PROJECT);
  if (existsSync(base)) throw new Error(`${base} exists; remove it to rebuild`);
  mkdirSync(base, { recursive: true });
  const { VectorStore } = await import('@esankhan3/anvil-knowledge-core');
  const lancedb = await import('@lancedb/lancedb');

  const cs = centres(partitions * 2, dim);
  const rand = prng(99);
  const store = new VectorStore(join(base, 'lancedb'));
  await store.init({ healCorrupt: true });
  const started = performance.now();
  const names = [];
  const batch = 5_000;
  for (let i = 0; i < rows; i += batch) {
    const chunks = [];
    for (let j = i; j < Math.min(rows, i + batch); j++) chunks.push(chunk(j, rand, cs, repos));
    for (const c of chunks.slice(0, 20)) names.push(c.entityName);
    await store.addChunks(chunks, { skipIndex: true });
    process.stderr.write(`\rrows ${Math.min(rows, i + batch)}/${rows}`);
  }
  console.error(`\nwritten in ${Math.round((performance.now() - started) / 1000)}s; FTS + scalar indexes…`);
  await store.ensureFtsIndex();
  await store.ensureScalarIndexes();
  console.error(`IVF_FLAT, ${partitions} partitions…`);
  const table = await (await lancedb.connect(join(base, 'lancedb'))).openTable('chunks');
  await table.createIndex('vector', { config: lancedb.Index.ivfFlat({ numPartitions: partitions }) });
  console.error(`indexes built (${Math.round((performance.now() - started) / 1000)}s total)`);

  const repoNames = Array.from({ length: repos }, (_, r) => `repo-${String(r).padStart(3, '0')}`);
  const perRepo = Math.round(rows / repos);
  writeFileSync(join(base, 'index_stats.json'), JSON.stringify({
    project: PROJECT, repos: repoNames.map((name) => ({ name, chunkCount: perRepo, language: 'typescript' })),
    totalChunks: rows, totalTokens: 0, embeddingProvider: 'custom', embeddingDimensions: dim,
    crossRepoEdges: 0, lastIndexed: new Date().toISOString(), indexDurationMs: 0,
  }));
  writeFileSync(join(base, 'index_generation'), JSON.stringify({ generation: 1, updatedAt: new Date().toISOString() }));

  // Queries: identifiers that exist, identifier fragments, natural language.
  const qr = prng(5);
  const queries = [];
  for (let q = 0; q < 2000; q++) {
    const k = q % 4;
    queries.push(k === 0 ? names[Math.floor(qr() * names.length)]
      : k === 1 ? `${cap(word(qr))}${cap(word(qr))}`
        : sentence(qr, 4 + Math.floor(qr() * 4)));
  }
  writeFileSync(join(dataDir, 'loadtest.json'), JSON.stringify({ rows, dim, partitions, repos, nprobes: Math.max(1, Math.round(partitions * 0.11)), queries }));
  console.error(`done: ${rows} rows, ${partitions} partitions (${perPartition} rows each), nprobes ${Math.round(partitions * 0.11)}`);
}

// ── run ─────────────────────────────────────────────────────────────────────

/** OpenAI-compatible embeddings: a vector near a data cluster, by text hash. */
async function startEmbedder(port, dim, partitions) {
  const cs = centres(partitions * 2, dim);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const input = (() => { try { return JSON.parse(body).input ?? []; } catch { return []; } })();
      const data = input.map((text, index) => {
        let h = 2166136261;
        for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
        return { object: 'embedding', index, embedding: vectorNear(cs[(h >>> 0) % cs.length], prng(h)) };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data, model: 'fake' }));
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return server;
}

/** pid → {ppid, rss bytes, cmd} for every process. */
function processTable() {
  const out = new Map();
  if (process.platform === 'linux') {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${d}/status`, 'utf8'))?.[1] ?? 0) * 1024;
        const cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ');
        out.set(Number(d), { ppid, rss, cmd });
      } catch { /* exited */ }
    }
  } else {
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' }).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (m) out.set(Number(m[1]), { ppid: Number(m[2]), rss: Number(m[3]) * 1024, cmd: m[4] });
    }
  }
  return out;
}

/** RSS of the primary's children: the workers and the host. */
function childRss(primaryPid) {
  let workers = 0;
  let host = 0;
  for (const p of processTable().values()) {
    if (p.ppid !== primaryPid) continue;
    if (p.cmd.includes('search-host.js')) host += p.rss;
    else workers += p.rss;
  }
  return { workers, host, total: workers + host };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Percentile of sorted ms, NaN when nothing completed. */
const pct = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN);
/** ms for the report: "—" for a cell where no request succeeded. */
const ms = (v) => (Number.isFinite(v) ? v.toFixed(0) : '—');
const mb = (b) => `${Math.round(b / 1048576)}`;

async function waitFor(fn, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { if (await fn()) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function runMode(mode, meta, ns, opts) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const { SearchHostClient } = await import('@esankhan3/anvil-knowledge-core');
  const home = mkdtempSync(join(tmpdir(), 'csm-lt-home-'));
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(),
    CODE_SEARCH_DATA_DIR: dataDir, CODE_SEARCH_LLM_MODE: 'none', CODE_SEARCH_RERANKER_PROVIDER: 'none',
    CODE_SEARCH_EMBEDDING_PROVIDER: 'custom', CODE_SEARCH_EMBEDDING_BASE_URL: `http://127.0.0.1:${opts.embedPort}`,
    CODE_SEARCH_EMBEDDING_MODEL: 'fake', CODE_SEARCH_EMBEDDING_DIMENSIONS: String(meta.dim),
    CODE_SEARCH_WORKERS: String(opts.workers), CODE_SEARCH_VECTOR_NPROBES: String(meta.nprobes),
    CODE_SEARCH_STORAGE_CACHE_MAX_BYTES: String(opts.cacheBytes),
    ...(mode === 'off' ? {} : { CODE_SEARCH_SEARCH_HOST: '1' }),
    ...(/^on-arena\d+$/.test(mode) ? { MALLOC_ARENA_MAX: mode.slice('on-arena'.length) } : {}),
    ...(mode === 'on-cache2x' ? { CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES: String(2 * opts.cacheBytes) } : {}),
  };
  const server = spawn(process.execPath, [BIN, '--serve', '--port', String(opts.port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  server.stderr.on('data', (d) => { stderr += d; });
  const base = `http://127.0.0.1:${opts.port}`;
  const results = [];
  try {
    await waitFor(async () => (await fetch(`${base}/health`)).ok, 60_000, `health\n${stderr}`);
    await waitFor(() => (stderr.match(/Server running for/g) ?? []).length >= opts.workers, 60_000, `${opts.workers} workers\n${stderr}`);
    if (mode !== 'off') await waitFor(() => /Search host \d+ serving/.test(stderr), 60_000, `the search host\n${stderr}`);
    const socket = join(env.TMPDIR, `csm-search-${server.pid}.sock`);
    /** The host's stats; null with the host off, or down. */
    const hostStats = async () => {
      if (mode === 'off') return null;
      const c = new SearchHostClient(socket, { connectWaitMs: 2_000 });
      try { return (await c.request({ op: 'stats' })).header.result; } catch { return null; } finally { c.close(); }
    };

    let next = 0;
    const query = () => meta.queries[next++ % meta.queries.length];
    const clients = [];
    const client = async (i) => {
      if (!clients[i]) {
        const c = new Client({ name: `lt-${i}`, version: '1.0.0' });
        await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
        clients[i] = c;
      }
      return clients[i];
    };
    /** n clients until `total` requests completed; latencies in ms. */
    const round = async (n, total) => {
      const lat = [];
      let issued = 0;
      let errors = 0;
      await Promise.all(Array.from({ length: n }, async (_, i) => {
        const c = await client(i);
        while (issued < total) {
          issued++;
          const t0 = performance.now();
          try {
            const r = await c.callTool({ name: 'search_code', arguments: { query: query() } });
            if (r.isError) errors++;
            else lat.push(performance.now() - t0);
          } catch {
            errors++; // e.g. the worker serving it was killed (out of memory)
          }
        }
      }));
      return { lat: lat.sort((a, b) => a - b), errors };
    };

    process.stderr.write(`[${mode}] warm-up…`);
    await round(8, 200);
    console.error(' done');
    for (const n of ns) {
      const total = Math.max(250, 20 * n);
      let peak = { workers: 0, host: 0, total: 0 };
      const sampler = setInterval(() => {
        const r = childRss(server.pid);
        if (r.total > peak.total) peak = r;
      }, 250);
      const started = performance.now();
      const { lat, errors } = await round(n, total);
      const wallS = (performance.now() - started) / 1000;
      clearInterval(sampler);
      const end = childRss(server.pid);
      const hs = await hostStats();
      const row = {
        mode, n, requests: lat.length, errors, rps: lat.length / wallS,
        p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), max: pct(lat, 1),
        queueWait: hs?.queueWaitMs ?? null, hostQueryMs: hs?.queryMs ?? null, cacheBytes: hs?.cache?.sizeBytes ?? null,
        peak, end,
      };
      results.push(row);
      console.error(`[${mode}] N=${n}: p50 ${ms(row.p50)} p95 ${ms(row.p95)} p99 ${ms(row.p99)} ms, `
        + `RSS peak ${mb(peak.total)} MB (host ${mb(peak.host)}), errors ${errors}`
        + (hs ? `, host queue wait p95 ${hs.queueWaitMs.p95} ms, host cache ${mb(hs.cache.sizeBytes)} MB` : ''));
    }
    for (const c of clients) await c?.close().catch(() => {});
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => { server.once('exit', r); setTimeout(r, 10_000); });
    rmSync(home, { recursive: true, force: true });
  }
  return results;
}

async function run() {
  const meta = JSON.parse(readFileSync(join(dataDir, 'loadtest.json'), 'utf8'));
  const modes = opt('modes', 'off,on,on-arena4,on-cache2x').split(',');
  const ns = opt('ns', '1,4,8,16,32').split(',').map(Number);
  const opts = {
    workers: Number(opt('workers', 4)),
    cacheBytes: Number(opt('cache-bytes', 200 * 1048576)),
    port: Number(opt('port', 47412)),
    embedPort: Number(opt('embed-port', 47413)),
  };
  const embedder = await startEmbedder(opts.embedPort, meta.dim, meta.partitions);
  const all = [];
  try {
    for (const mode of modes) all.push(...await runMode(mode, meta, ns, opts));
  } finally {
    embedder.close();
  }

  const lines = [
    `Load test: ${meta.rows} rows × ${meta.dim} dims, IVF_FLAT ${meta.partitions} partitions (~${Math.round(meta.rows / meta.partitions)} rows each), `
    + `nprobes ${meta.nprobes}, cache budget ${mb(opts.cacheBytes)} MB per process, ${opts.workers} workers, `
    + `${process.platform}/${process.arch}, ${cpus().length} CPUs, node ${process.version}`,
    '',
    '| mode | N | ok | req/s | p50 ms | p95 ms | p99 ms | max ms | host queue wait p50/p95/max ms | host query p50/p95 ms | RSS peak workers+host MB (host) | RSS end MB | errors |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...all.map((r) => `| ${r.mode} | ${r.n} | ${r.requests} | ${r.rps.toFixed(1)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} | ${ms(r.max)} | `
      + `${r.queueWait ? `${r.queueWait.p50}/${r.queueWait.p95}/${r.queueWait.max}` : '—'} | ${r.hostQueryMs ? `${r.hostQueryMs.p50}/${r.hostQueryMs.p95}` : '—'} | `
      + `${mb(r.peak.total)} (${mb(r.peak.host)}) | ${mb(r.end.total)} | ${r.errors} |`),
  ];
  const off = all.filter((r) => r.mode === 'off');
  for (const mode of modes.filter((m) => m !== 'off')) {
    const on = all.filter((r) => r.mode === mode);
    if (!off.length || !on.length) continue;
    // A cell with no p95 (every request failed, in either mode) or with
    // errors in the host mode fails the check.
    const checks = on.filter((r) => r.n <= 16).map((r) => {
      const o = off.find((x) => x.n === r.n);
      const delta = o ? r.p95 - o.p95 : NaN;
      return { n: r.n, delta, ok: Number.isFinite(delta) && delta <= 50 && !r.errors };
    });
    const peakOn = Math.max(...on.map((r) => r.peak.total));
    const peakOff = Math.max(...off.map((r) => r.peak.total));
    const signed = (d) => (Number.isFinite(d) ? `${d >= 0 ? '+' : ''}${d.toFixed(0)} ms` : 'no p95');
    lines.push('', `${mode} vs off: p95 delta ${checks.map((c) => `N=${c.n} ${signed(c.delta)}${c.ok ? '' : ' (FAIL)'}`).join(', ')}; `
      + `peak RSS ${mb(peakOn)} MB vs ${mb(peakOff)} MB → acceptance ${checks.every((c) => c.ok) && peakOn < peakOff ? 'PASS' : 'FAIL'}`);
  }
  const report = lines.join('\n');
  console.log(report);
  writeFileSync(join(dataDir, `loadtest-report-${Date.now()}.md`), `${report}\n`);
}

await (cmd === 'build' ? build() : run());
