/**
 * Test helper for the Zoekt grep core: finds zoekt-git-index and
 * zoekt-webserver (ZOEKT_BIN_DIR, else PATH), builds git repos in temp
 * directories, indexes them with the usual indexing flags and runs zoekt-webserver on
 * a free localhost port.
 *
 * Without the binaries every test that needs them is skipped with
 * ZOEKT_SKIP_REASON; build them with scripts/build-zoekt.sh.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { ZoektClient } from '../zoekt/client.js';
import { Reader, decodeListResponse, encodeListRequest, type ZoektQ } from '../zoekt/proto.js';

function findBinary(name: string): string | null {
  const dirs = [process.env.ZOEKT_BIN_DIR, ...(process.env.PATH ?? '').split(delimiter)].filter((d): d is string => !!d);
  for (const d of dirs) if (existsSync(join(d, name))) return join(d, name);
  return null;
}

export const ZOEKT_BIN = { gitIndex: findBinary('zoekt-git-index'), webserver: findBinary('zoekt-webserver') };

/** Reason to skip, or false when both binaries are there. */
export const ZOEKT_SKIP_REASON: string | false = ZOEKT_BIN.gitIndex && ZOEKT_BIN.webserver
  ? false
  : 'zoekt-git-index and zoekt-webserver not found in ZOEKT_BIN_DIR or PATH (build them: packages/code-search-mcp/scripts/build-zoekt.sh)';

export function tmpDir(prefix = 'zk-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/**
 * A git repo at root/folder with these files committed on main (no
 * normalisation: bytes as given). `origin` sets remote.origin.url, which makes
 * Zoekt name the repo host/org/name instead of the folder.
 */
export function makeRepo(root: string, folder: string, files: Record<string, string | Buffer>, opts: { origin?: string } = {}): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  if (opts.origin) git(dir, 'remote', 'add', 'origin', opts.origin);
  for (const [path, content] of Object.entries(files)) {
    const p = join(dir, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'fixture');
  return dir;
}

/** zoekt-git-index with the usual indexing flags. */
export function indexRepo(indexDir: string, repoDir: string): void {
  execFileSync(ZOEKT_BIN.gitIndex!, [
    '-allow_missing_branches', '-index', indexDir, '-max_trigram_count', '20000', '-file_limit', '2097152', repoDir,
  ], { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export interface ZoektServer {
  addr: string;
  port: number;
  indexDir: string;
  /** The running zoekt-webserver's process id (null when stopped). */
  readonly pid: number | null;
  /** Its Prometheus metrics (zoekt_search_running, ...) from /metrics, on the same port as gRPC. */
  metrics(): Promise<Map<string, number>>;
  stop(): Promise<void>;
  /** Starts it again on the same port and index. */
  start(): Promise<void>;
}

/** Runs zoekt-webserver (-index DIR -rpc) and waits until it lists `expectRepos` repos with no crash. */
export async function startZoekt(indexDir: string, expectRepos: number, port?: number): Promise<ZoektServer> {
  const p = port ?? await freePort();
  const addr = `127.0.0.1:${p}`;
  let proc: ChildProcess | null = null;
  let stderr = '';
  const server: ZoektServer = {
    addr, port: p, indexDir,
    get pid() { return proc && proc.exitCode === null ? proc.pid ?? null : null; },
    async metrics() {
      const text = await (await fetch(`http://${addr}/metrics`)).text();
      const m = new Map<string, number>();
      for (const line of text.split('\n')) {
        const r = /^([a-z_:]+(?:\{[^}]*\})?) (\S+)$/.exec(line);
        if (r) m.set(r[1], Number(r[2]));
      }
      return m;
    },
    async start() {
      stderr = '';
      proc = spawn(ZOEKT_BIN.webserver!, ['-index', indexDir, '-listen', addr, '-rpc'], { stdio: ['ignore', 'ignore', 'pipe'] });
      proc.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
      const client = new ZoektClient(addr);
      const until = Date.now() + 30_000;
      try {
        for (;;) {
          if (proc.exitCode !== null) throw new Error(`zoekt-webserver exited ${proc.exitCode}: ${stderr}`);
          try {
            const l = decodeListResponse(await client.list(encodeListRequest(), { deadline: Date.now() + 2000, timeoutMs: 2000 }));
            if (l.crashes === 0 && l.repos.length === expectRepos) return;
          } catch { /* not up yet */ }
          if (Date.now() > until) throw new Error(`zoekt-webserver at ${addr} not ready: ${stderr}`);
          await new Promise((r) => setTimeout(r, 50));
        }
      } finally {
        client.close();
      }
    },
    async stop() {
      const p0 = proc;
      proc = null;
      if (!p0 || p0.exitCode !== null) return;
      await new Promise<void>((resolve) => { p0.once('exit', () => resolve()); p0.kill('SIGKILL'); });
    },
  };
  await server.start();
  return server;
}

/** Builds repos under a temp root, indexes them into a temp index and starts zoekt-webserver. */
export async function zoektFixture(repos: Array<{ folder: string; files: Record<string, string | Buffer>; origin?: string }>): Promise<ZoektServer & { root: string; cleanup(): Promise<void> }> {
  const root = tmpDir('zk-repos-');
  const indexDir = tmpDir('zk-index-');
  for (const r of repos) indexRepo(indexDir, makeRepo(root, r.folder, r.files, { origin: r.origin }));
  const server = await startZoekt(indexDir, repos.length);
  return Object.assign(server, {
    root,
    async cleanup() {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(indexDir, { recursive: true, force: true });
    },
  });
}

/** Deterministic pseudo-random numbers (mulberry32), for property tests that print their seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The seed for a property test: PROPERTY_SEED if set, else random; printed on failure by the caller. */
export function propertySeed(): number {
  const s = Number(process.env.PROPERTY_SEED);
  return Number.isInteger(s) ? s : Math.floor(Math.random() * 2 ** 31);
}

/** A tiny protobuf writer for building Zoekt responses in tests. */
export const pb = {
  varint(n: number): number[] { const o: number[] = []; while (n >= 0x80) { o.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } o.push(n); return o; },
  /** Varint field. */
  v(field: number, n: number): number[] { return [...pb.varint(field << 3), ...pb.varint(n)]; },
  /** Length-delimited field (bytes, string or nested message). */
  b(field: number, b: number[] | string): number[] {
    const bytes = typeof b === 'string' ? [...Buffer.from(b)] : b;
    return [...pb.varint((field << 3) | 2), ...pb.varint(bytes.length), ...bytes];
  },
  location(line: number): number[] { return [...pb.v(1, 0), ...pb.v(2, line), ...pb.v(3, 1)]; },
  range(a: number, b: number): number[] { return [...pb.b(1, pb.location(a)), ...pb.b(2, pb.location(b))]; },
  /** A FileMatch with one content chunk per [text, firstLine, [rangeStartLine, rangeEndLine][]], and Zoekt's score when given. */
  fileMatch(repo: string, path: string, chunks: Array<[string, number, Array<[number, number]>]>, score?: number): number[] {
    const cs = chunks.flatMap(([text, first, ranges]) => pb.b(7, [...pb.b(1, text), ...pb.b(2, pb.location(first)), ...ranges.flatMap(([a, b]) => pb.b(4, pb.range(a, b)))]));
    const sc: number[] = [];
    if (score !== undefined) { const d = Buffer.alloc(8); d.writeDoubleLE(score); sc.push(...pb.varint((1 << 3) | 1), ...d); }
    return [...sc, ...pb.b(3, path), ...pb.b(4, repo), ...cs, ...pb.b(12, 'Go'), ...pb.b(15, 'c0ffee')];
  },
  /** SearchResponse: stats fields (number -> value) and files. */
  searchResponse(stats: Record<number, number>, files: number[][]): Buffer {
    const st = Object.entries(stats).flatMap(([f, n]) => pb.v(Number(f), n));
    return Buffer.from([...pb.b(1, st), ...files.flatMap((f) => pb.b(3, f))]);
  },
  /** ListResponse with these repos (name, source, index shards: 1 when not given). */
  listResponse(repos: Array<[string, string] | [string, string, number]>, crashes = 0): Buffer {
    const rs = repos.flatMap(([name, source, shards = 1]) => pb.b(1, [...pb.b(1, [...pb.b(2, name), ...pb.b(4, source)]), ...pb.b(3, pb.v(2, shards))]));
    return Buffer.from([...rs, ...(crashes ? pb.v(3, crashes) : [])]);
  },
};

/** Test-only decoder of a SearchRequest back to the ZoektQ shape and the options, to check what reaches Zoekt. */
export function decodeSearchRequest(buf: Buffer): { query: ZoektQ; opts: Record<string, number | boolean>; maxWallTimeMs: number } {
  const fields = (s: number, e: number) => {
    const r = new Reader(buf, s, e);
    const out: Array<{ field: number; wire: number; value: number | [number, number] }> = [];
    while (!r.done()) {
      const { field, wire } = r.tag();
      if (wire === 0) out.push({ field, wire, value: r.varint() });
      else if (wire === 2) out.push({ field, wire, value: r.span() });
      else r.skip(wire);
    }
    return out;
  };
  const str = (v: [number, number]) => buf.toString('utf8', v[0], v[1]);
  const flags = (fs: ReturnType<typeof fields>, names: Record<number, string>) => {
    const o: Record<string, string | boolean> = {};
    for (const f of fs) o[names[f.field]] = f.wire === 2 ? str(f.value as [number, number]) : f.value === 1;
    return o;
  };
  const q = (s: number, e: number): ZoektQ => {
    const [f] = fields(s, e);
    const sub = f.value as [number, number];
    switch (f.field) {
      case 13: { const o = flags(fields(...sub), { 1: 'pattern', 2: 'caseSensitive', 3: 'fileName', 4: 'content' }); return { substring: { caseSensitive: false, ...o } as never }; }
      case 2: { const o = flags(fields(...sub), { 1: 'regexp', 2: 'fileName', 3: 'content', 4: 'caseSensitive' }); return { regexp: { caseSensitive: false, ...o } as never }; }
      case 4: return { language: str(fields(...sub)[0].value as [number, number]) };
      case 5: return { const: f.value === 1 };
      case 10: return { repoSet: fields(...sub).map((entry) => str(fields(...(entry.value as [number, number]))[0].value as [number, number])) };
      case 14: return { and: fields(...sub).map((c) => q(...(c.value as [number, number]))) };
      case 15: return { or: fields(...sub).map((c) => q(...(c.value as [number, number]))) };
      case 16: return { not: q(...(fields(...sub)[0].value as [number, number])) };
      case 17: { const o = flags(fields(...sub), { 1: 'pattern', 2: 'exact' }); return { branch: { exact: false, ...o } as never }; }
      default: throw new Error(`unexpected Q field ${f.field}`);
    }
  };
  let query: ZoektQ = { const: false };
  const opts: Record<string, number | boolean> = {};
  let maxWallTimeMs = 0;
  const names: Record<number, string> = { 3: 'shardMaxMatchCount', 4: 'totalMaxMatchCount', 5: 'shardRepoMaxMatchCount', 8: 'maxDocDisplayCount', 9: 'numContextLines', 10: 'chunkMatches', 16: 'maxMatchDisplayCount' };
  for (const f of fields(0, buf.length)) {
    if (f.field === 1) query = q(...(f.value as [number, number]));
    if (f.field !== 2) continue;
    for (const o of fields(...(f.value as [number, number]))) {
      if (o.field === 6) {
        for (const d of fields(...(o.value as [number, number]))) maxWallTimeMs += d.field === 1 ? (d.value as number) * 1000 : (d.value as number) / 1e6;
      } else if (o.wire === 0) {
        // int64 -1 arrives as 2^64 - 1 (precision lost above 2^53): read it back as -1.
        opts[names[o.field] ?? `f${o.field}`] = (o.value as number) > 2 ** 53 ? -1 : (o.value as number);
      }
    }
  }
  return { query, opts, maxWallTimeMs };
}
