/**
 * The ref cache: a branch, tag or commit of a repo other than the clone's
 * default branch, fetched from GitHub on first use and kept for a while.
 * It lives in the cluster primary (or the one process); workers lease entries
 * over IPC (ref-pool.ts).
 *
 * acquire({ root, folder, ref, index }) gives a lease on either
 *   - { kind: 'default' }: the ref is the clone's default branch (or HEAD, or
 *     a prefix of the clone's HEAD commit): serve it from the clone and the
 *     main index, no network, no git; or
 *   - { kind: 'tree' }: a standalone depth-1 checkout at <dir>/trees/<folder>@<sha40>,
 *     ordinary git checkout so read_file and list_tree run on it unchanged,
 *     plus (index: true, Zoekt on) a Zoekt shard in <dir>/zoekt, listed by the
 *     ref zoekt-webserver as "<folder>@<sha40>" (target.zoektFolder).
 *
 * Git is only ever given a validated 40-hex SHA, never the caller's string.
 * The clone is never read by git. A leased entry is never evicted. Error
 * messages carry no tool prefix: the tool writes "<tool>: <message>". Nothing
 * here logs or returns a token (git stderr goes through scrub()).
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { GitHubClient, scrub } from './github/client.js';
import { gitEnv, redactToken, runNice, type RunFn, type RunOptions, type RunResult } from './git-exec.js';
import { credentialsFromEnv, GitHubCredentialError, type GitHubCredentials } from './github/credentials.js';
import { metrics } from './observability/metrics.js';
import { repoIdentity, type RepoIdentity } from './repo-identity.js';
import { BusyError, ConcurrencyGate, ZoektClient, abortError, folderFromSource } from './zoekt/index.js';
import { decodeListResponse, encodeListRequest } from './zoekt/proto.js';

const GiB = 1024 ** 3;

/** Mutable for tests, like FILE_LIMITS. */
export const REF_LIMITS = {
  /** Branch or tag name -> SHA, kept this long. */
  resolveTtlMs: 300_000,
  /** An unknown ref is remembered this long. */
  unknownTtlMs: 60_000,
  /** Fetches (and index runs) at once, pool-wide. */
  fetchConcurrency: 2,
  /** Fetches waiting beyond that; more get "busy". */
  fetchQueue: 16,
  /** Kill git after this long. */
  fetchTimeoutMs: 300_000,
  /** Kill zoekt-git-index after this long. */
  indexTimeoutMs: 300_000,
  /** TERM, then KILL this much later. */
  killGraceMs: 10_000,
  /** How long a call waits for a first fetch before "still fetching". */
  waitMs: 60_000,
  /** Entries unused this long are removed. */
  maxAgeMs: 86_400_000,
  /** A fetch is refused when the cache's disk has less free. */
  minFreeBytes: 5 * GiB,
  /** Repos per grep that has a ref (used by the tool). */
  maxRepos: 10,
  /** A lease not released by then is dropped. */
  leaseMaxMs: 900_000,
  /** How long to wait for the ref web server to list a new shard. */
  listedWaitMs: 15_000,
  /** Poll interval for that. */
  listPollMs: 200,
  /** Eviction timer. */
  evictEveryMs: 600_000,
  /** Default CODE_SEARCH_REF_CACHE_MAX_BYTES. */
  maxBytes: 5 * GiB,
};

export type RefErrorCode =
  | 'invalid_ref' | 'unknown_ref' | 'no_cache' | 'no_credentials' | 'no_origin' | 'repo_not_visible' | 'github'
  | 'fetch_failed' | 'index_failed' | 'busy' | 'still_fetching' | 'disk_low' | 'empty_repo';

/** `message` has no tool prefix. */
export class RefError extends Error {
  constructor(readonly code: RefErrorCode, message: string) {
    super(message);
    this.name = 'RefError';
  }
}

export type RefTarget =
  | { kind: 'default'; folder: string; commit: string }
  | { kind: 'tree'; folder: string; commit: string; dir: string; zoektFolder: string };

export type RefOutcome = 'default' | 'hit' | 'miss';

export interface RefLease {
  target: RefTarget;
  /** How the call was served (for the ref_cache metric). */
  outcome?: RefOutcome;
  release(): void;
}

/**
 * `tree: true` skips the default-branch shortcut: a ref that names the clone's
 * HEAD is served as a checkout too (grep_code on the ref engine searches the
 * default-branch folders of a multi-repo call there as well).
 */
export interface RefRequest { root: string; folder: string; ref: string; index: boolean; tree?: boolean }

export interface RefStore {
  acquire(req: RefRequest, signal?: AbortSignal): Promise<RefLease>;
}

// ---------------------------------------------------------------- grammar --

/** The ref grammar: false means reject without any API call. */
export function validRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 255) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock')) return false;
  return !(ref.includes('..') || ref.includes('@{') || ref.includes('//'));
}

const FULL_SHA = /^[0-9a-f]{40}$/i;
const HEX_REF = /^[0-9a-f]{7,40}$/i;
const GH_NAME = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

// -------------------------------------------------------------- processes --

export type { RunOptions, RunResult, RunFn };
export type StatfsFn = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
export type RmFn = (path: string) => Promise<void>;

/** `nice -n 10 <cmd> <args>` (git-exec.ts), killed REF_LIMITS.killGraceMs after a TERM. */
export const defaultRun: RunFn = (cmd, args, opts) => runNice(cmd, args, { killGraceMs: REF_LIMITS.killGraceMs, ...opts });

// ------------------------------------------------------------------ cache --

export interface RefCacheOptions {
  /** Cache directory; null = no ref cache (only default-branch refs are served). */
  dir: string | null;
  creds: GitHubCredentials;
  client: Pick<GitHubClient, 'resolveRef'>;
  /** gRPC address of the ref zoekt-webserver. */
  zoektAddr: string;
  /** -file_limit for zoekt-git-index. */
  fileLimit: number;
  now?: () => number;
  run?: RunFn;
  statfs?: StatfsFn;
  /** CODE_SEARCH_REF_CACHE_MAX_BYTES (default REF_LIMITS.maxBytes). */
  maxBytes?: number;
  /** ${serverUrl}/${org}/${repo}.git is fetched; the auth header goes only to https. Default GITHUB_SERVER_URL or https://github.com. */
  serverUrl?: string;
  /** Index refs with Zoekt. Default: CODE_SEARCH_ZOEKT_INDEX_DIR is set. */
  zoektOn?: boolean;
  /** zoekt-git-index (default: in ZOEKT_BIN_DIR when set, else on PATH). */
  zoektBin?: string;
  /** Removes one file or directory tree (test hook: order of removals). */
  rm?: RmFn;
  /** Receives the outcome of every acquire (default: code_search_queries_total{mode="ref_cache"}). */
  count?: (outcome: RefOutcome) => void;
  log?: (line: string) => void;
}

interface Entry {
  key: string;
  folder: string;
  org: string;
  repo: string;
  sha: string;
  dir: string;
  /** Zoekt repo id of its shards; null when not indexed. */
  id: number | null;
  bytes: number;
  lastUsed: number;
  /** lease id -> taken at. */
  leases: Map<number, number>;
  indexed: boolean;
}

interface Spec { key: string; folder: string; org: string; repo: string; sha: string; ref: string }
interface JobResult { entry: Entry; indexError?: RefError }
interface Job { promise: Promise<JobResult>; startedAt: number; wantIndex: boolean }

type Resolved = { kind: 'sha'; sha: string; at: number; permanent: boolean } | { kind: 'unknown'; at: number; error: RefError };

const mb = (b: number): string => (b / 1e6).toFixed(1);

function rmDefault(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true });
}

/** Total size of a tree: lstat sizes, symlinks not followed. */
async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let names: import('node:fs').Dirent[];
    try { names = await readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const n of names) {
      const p = join(d, n.name);
      if (n.isDirectory()) stack.push(p);
      else { try { total += (await lstat(p)).size; } catch { /* vanished */ } }
    }
  }
  return total;
}

export class RefCache implements RefStore {
  private readonly dir: string | null;
  private readonly creds: GitHubCredentials;
  private readonly client: Pick<GitHubClient, 'resolveRef'>;
  private readonly now: () => number;
  private readonly run: RunFn;
  private readonly statfs: StatfsFn;
  private readonly rm: RmFn;
  /** CODE_SEARCH_REF_CACHE_MAX_BYTES; settable (tests). */
  maxBytes: number;
  private readonly serverUrl: string;
  private readonly zoektOn: boolean;
  private readonly zoektBin: string;
  private readonly zoektAddr: string;
  private readonly fileLimit: number;
  private readonly count: (o: RefOutcome) => void;
  private readonly log: (line: string) => void;
  private readonly gate = new ConcurrencyGate(REF_LIMITS.fetchConcurrency, REF_LIMITS.fetchQueue);
  private zoektClient: ZoektClient | null = null;

  private readonly entries = new Map<string, Entry>();
  private readonly jobs = new Map<string, Job>();
  private readonly removing = new Map<string, Promise<void>>();
  private readonly resolved = new Map<string, Resolved>();
  private readonly resolving = new Map<string, Promise<string>>();
  private leaseSeq = 0;
  private nextId = 0;
  private evicting: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private overLimitLogged = false;

  constructor(opts: RefCacheOptions) {
    this.dir = opts.dir;
    this.creds = opts.creds;
    this.client = opts.client;
    this.zoektAddr = opts.zoektAddr;
    this.fileLimit = opts.fileLimit;
    this.now = opts.now ?? Date.now;
    this.run = opts.run ?? defaultRun;
    this.statfs = opts.statfs ?? ((p) => statfs(p));
    this.rm = opts.rm ?? rmDefault;
    this.maxBytes = opts.maxBytes ?? REF_LIMITS.maxBytes;
    this.serverUrl = (opts.serverUrl ?? process.env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/+$/, '');
    this.zoektOn = opts.zoektOn ?? !!process.env.CODE_SEARCH_ZOEKT_INDEX_DIR;
    this.zoektBin = opts.zoektBin ?? (process.env.ZOEKT_BIN_DIR ? join(process.env.ZOEKT_BIN_DIR, 'zoekt-git-index') : 'zoekt-git-index');
    this.count = opts.count ?? ((outcome) => metrics.queriesTotal.inc({ mode: 'ref_cache', outcome }));
    this.log = opts.log ?? ((line) => console.error(line));
  }

  /** What is cached now (tests, status). */
  snapshot(): Array<{ key: string; bytes: number; leases: number; indexed: boolean; lastUsed: number }> {
    return [...this.entries.values()].map((e) => ({ key: e.key, bytes: e.bytes, leases: e.leases.size, indexed: e.indexed, lastUsed: e.lastUsed }));
  }

  /** Creates the directories, deletes what a previous run left, starts the eviction timer. */
  async start(): Promise<void> {
    if (!this.dir) return;
    const sub = (n: string) => join(this.dir!, n);
    for (const n of ['trees', 'tmp', 'zoekt', 'home']) await mkdir(sub(n), { recursive: true });
    let cleared = 0;
    for (const n of ['trees', 'tmp', 'zoekt']) {
      for (const name of await readdir(sub(n))) {
        if (n === 'trees') cleared++;
        await rm(join(sub(n), name), { recursive: true, force: true });
      }
    }
    this.log(`[ref-cache] cleared ${cleared} entries left by the previous run`);
    this.log(`[ref-cache] ${this.dir}, at most ${Math.round(this.maxBytes / 1e6)} MB`);
    this.timer ??= setInterval(() => { void this.evict().catch((e) => this.log(`[ref-cache] eviction failed: ${(e as Error).message}`)); }, REF_LIMITS.evictEveryMs);
    this.timer.unref();
  }

  /** Stops the timer and the Zoekt client (tests, shutdown). */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.zoektClient?.close();
    this.zoektClient = null;
  }

  // -------------------------------------------------------------- acquire --

  async acquire(req: RefRequest, signal?: AbortSignal): Promise<RefLease> {
    const { root, folder, ref } = req;
    if (signal?.aborted) throw abortError(signal);
    if (!validRef(ref)) throw new RefError('invalid_ref', `"${ref}" is not a valid branch, tag or commit name.`);
    const id = await repoIdentity(root, folder);
    if (!id) throw new RefError('no_origin', `${folder} has no GitHub origin: "${ref}" cannot be fetched, and only its default branch is served.`);

    const B = id.defaultBranch;
    const hex = HEX_REF.test(ref) ? ref.toLowerCase() : null;
    if (!req.tree && (ref === 'HEAD' || (B !== undefined && (ref === B || ref === `refs/heads/${B}` || ref === `heads/${B}`))
      || (hex !== null && id.commit !== '' && id.commit.startsWith(hex)))) {
      return this.defaultLease(id);
    }
    if (!this.dir) {
      throw new RefError('no_cache', `"${ref}" is not the default branch of ${folder}${B ? ` (${B})` : ''}, and this server serves only the default branch (no ref cache configured).`);
    }
    if (!GH_NAME.test(id.org) || !GH_NAME.test(id.repo)) {
      throw new RefError('no_origin', `${folder} has an origin that cannot be fetched from: "${ref}" is not served, only its default branch.`);
    }

    // Wait for the answer at most waitMs; the work continues in the background.
    const startedAt = this.now();
    const state: { abandoned: boolean; key?: string } = { abandoned: false };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<RefLease>((resolve, reject) => {
        timer = setTimeout(() => {
          state.abandoned = true;
          const secs = Math.round((this.now() - ((state.key && this.jobs.get(state.key)?.startedAt) || startedAt)) / 1000);
          reject(new RefError('still_fetching', `fetching ${ref} of ${id.org}/${id.repo} from GitHub (${secs} s so far); it continues in the background. Retry in a minute.`));
        }, REF_LIMITS.waitMs);
        if (signal) {
          onAbort = () => { state.abandoned = true; reject(abortError(signal)); };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        this.serve(id, req, state).then(
          (lease) => { if (state.abandoned) lease.release(); else resolve(lease); },
          (e) => { if (!state.abandoned) reject(e); },
        );
      });
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private defaultLease(id: RepoIdentity): RefLease {
    this.count('default');
    return { target: { kind: 'default', folder: id.folder, commit: id.commit }, outcome: 'default', release: () => {} };
  }

  private async serve(id: RepoIdentity, req: { ref: string; index: boolean; tree?: boolean }, state: { key?: string }): Promise<RefLease> {
    const sha = await this.resolve(id, req.ref);
    if (!req.tree && id.commit !== '' && sha === id.commit) return this.defaultLease(id);
    const spec: Spec = { key: `${id.folder}@${sha}`, folder: id.folder, org: id.org, repo: id.repo, sha, ref: req.ref };
    state.key = spec.key;
    return this.ensure(spec, req.index && this.zoektOn);
  }

  // -------------------------------------------------------------- resolve --

  private async resolve(id: RepoIdentity, ref: string): Promise<string> {
    if (FULL_SHA.test(ref)) return ref.toLowerCase();
    const hex = HEX_REF.test(ref);
    const key = `${id.org}/${id.repo}\0${hex ? ref.toLowerCase() : ref}`;
    const hit = this.resolved.get(key);
    if (hit) {
      const age = this.now() - hit.at;
      if (hit.kind === 'unknown' && age < REF_LIMITS.unknownTtlMs) throw hit.error;
      if (hit.kind === 'sha' && (hit.permanent || age < REF_LIMITS.resolveTtlMs)) return hit.sha;
      this.resolved.delete(key);
    }
    if (this.needsToken() && this.creds.mode === 'none') throw this.noCredentials(id.org, id.repo, ref);
    let flight = this.resolving.get(key);
    if (!flight) {
      flight = this.client.resolveRef(id.org, id.repo, ref).then(
        (sha) => {
          this.remember(key, { kind: 'sha', sha: sha.toLowerCase(), at: this.now(), permanent: hex });
          return sha.toLowerCase();
        },
        (e: unknown) => { throw this.mapGithub(e, id, ref, key); },
      ).finally(() => { this.resolving.delete(key); });
      this.resolving.set(key, flight);
    }
    return flight;
  }

  private remember(key: string, r: Resolved): void {
    this.resolved.set(key, r);
    if (this.resolved.size > 5000) this.resolved.delete(this.resolved.keys().next().value as string);
  }

  private mapGithub(e: unknown, id: RepoIdentity, ref: string, key: string): RefError {
    const code = (e as { code?: string })?.code;
    const msg = scrub(e instanceof Error ? e.message : String(e));
    const B = id.defaultBranch;
    switch (code) {
      case 'unknown_ref': {
        const err = new RefError('unknown_ref', `unknown ref "${ref}" in ${id.org}/${id.repo}: GitHub has no branch, tag or commit of that name.${B ? ` The default branch is ${B}.` : ''}`);
        this.remember(key, { kind: 'unknown', at: this.now(), error: err });
        return err;
      }
      case 'not_found':
        return new RefError('repo_not_visible', `${id.org}/${id.repo} is not visible to this server's GitHub credentials, so "${ref}" cannot be looked up.`);
      case 'empty_repo':
        return new RefError('empty_repo', `${id.org}/${id.repo} is an empty repository: it has no "${ref}".`);
      case 'no_credentials':
        return this.noCredentials(id.org, id.repo, ref);
      default:
        return new RefError('github', `looking up "${ref}" in ${id.org}/${id.repo} on GitHub failed: ${msg}`);
    }
  }

  private noCredentials(org: string, repo: string, ref: string): RefError {
    return new RefError('no_credentials', `fetching "${ref}" of ${org}/${repo} needs GitHub credentials, and this server has none configured.`);
  }

  private needsToken(): boolean {
    return this.serverUrl.startsWith('https:');
  }

  // --------------------------------------------------------- lease / ensure --

  private lease(e: Entry, outcome: RefOutcome): RefLease {
    const t = this.now();
    e.lastUsed = t;
    const id = ++this.leaseSeq;
    e.leases.set(id, t);
    let done = false;
    return {
      target: { kind: 'tree', folder: e.folder, commit: e.sha, dir: e.dir, zoektFolder: e.key },
      outcome,
      release: () => {
        if (done) return;
        done = true;
        e.leases.delete(id);
        e.lastUsed = this.now();
      },
    };
  }

  private purgeLeases(e: Entry): void {
    const t = this.now();
    for (const [id, at] of e.leases) {
      if (t - at > REF_LIMITS.leaseMaxMs) {
        e.leases.delete(id);
        this.log(`[ref-cache] a lease on ${e.key} expired after ${Math.round(REF_LIMITS.leaseMaxMs / 60000)} min`);
      }
    }
  }

  private async ensure(spec: Spec, wantIndex: boolean): Promise<RefLease> {
    let waited = false;
    for (;;) {
      const e = this.entries.get(spec.key);
      if (e && (!wantIndex || e.indexed)) {
        const outcome: RefOutcome = waited ? 'miss' : 'hit';
        if (!waited) this.count('hit');
        return this.lease(e, outcome);
      }
      let job = this.jobs.get(spec.key);
      if (!job) {
        if (!e) {
          if (this.needsToken() && this.creds.mode === 'none') throw this.noCredentials(spec.org, spec.repo, spec.ref);
          await this.checkDisk();
          if (this.jobs.has(spec.key) || this.entries.has(spec.key)) continue; // another call got there first
        }
        job = this.startJob(spec, wantIndex);
      }
      if (!waited) { waited = true; this.count('miss'); }
      const r = await job.promise;
      if (wantIndex && job.wantIndex && r.indexError) throw r.indexError;
    }
  }

  private async checkDisk(): Promise<void> {
    let free: number;
    try {
      const s = await this.statfs(this.dir!);
      free = Number(s.bavail) * Number(s.bsize);
    } catch { return; }
    if (free < REF_LIMITS.minFreeBytes) {
      const gib = REF_LIMITS.minFreeBytes / GiB;
      throw new RefError('disk_low', `the ref cache is off for now: less than ${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB of disk is free. Only the default branch is served.`);
    }
  }

  private startJob(spec: Spec, wantIndex: boolean): Job {
    const job: Job = { startedAt: this.now(), wantIndex, promise: null as unknown as Promise<JobResult> };
    job.promise = this.gate.run(async (): Promise<JobResult> => {
      await this.removing.get(spec.key);
      const entry = this.entries.get(spec.key) ?? await this.materialise(spec);
      const pin = this.lease(entry, 'miss');
      try {
        if (wantIndex && !entry.indexed) {
          try { await this.indexEntry(entry, spec); } catch (e) { return { entry, indexError: e as RefError }; }
        }
        return { entry };
      } finally {
        pin.release();
      }
    }).catch((e: unknown) => {
      if (e instanceof BusyError) throw new RefError('busy', `busy: ${e.limit} refs are being fetched and ${e.queue} are waiting. Retry shortly.`);
      throw e;
    }).finally(() => {
      this.jobs.delete(spec.key);
      // After the callers waiting on this job have taken their leases.
      setImmediate(() => { void this.evict().catch((err) => this.log(`[ref-cache] eviction failed: ${(err as Error).message}`)); });
    });
    this.jobs.set(spec.key, job);
    return job;
  }

  // ----------------------------------------------------------- materialise --

  private gitEnv(token: string | null): Record<string, string> {
    return gitEnv({ home: join(this.dir!, 'home'), serverUrl: this.serverUrl, token: this.needsToken() ? token : null });
  }

  /** Runs one process with a hard timeout (TERM, KILL later); never throws on a non-zero exit. */
  private async exec(cmd: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<RunResult & { timedOut: boolean }> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await this.run(cmd, args, { env, signal: ctl.signal });
      return { ...r, timedOut: ctl.signal.aborted };
    } finally {
      clearTimeout(t);
    }
  }

  private redact(text: string, token: string | null): string {
    return redactToken(text, token);
  }

  private gitFail(r: RunResult & { timedOut: boolean }, token: string | null, what: string): string {
    if (r.timedOut) return `${what} timed out after ${Math.round(REF_LIMITS.fetchTimeoutMs / 1000)} s`;
    const text = this.redact(r.stderr.trim() || `${what} exited with ${r.code}`, token).replace(/\s+/g, ' ');
    return text.length > 300 ? `${text.slice(0, 300)}...` : text;
  }

  private async materialise(spec: Spec): Promise<Entry> {
    const dir = this.dir!;
    const { key, org, repo, sha, ref } = spec;
    const t0 = this.now();
    let token: string | null = null;
    if (this.needsToken()) {
      let t;
      try { t = await this.creds.tokenFor(org); } catch (e) {
        if (e instanceof GitHubCredentialError) throw new RefError('no_credentials', scrub(e.message));
        throw new RefError('github', `getting a GitHub token for ${org} failed: ${scrub((e as Error).message)}`);
      }
      if (!t) throw this.noCredentials(org, repo, ref);
      token = t.token;
    }
    const env = this.gitEnv(token);
    const tmp = join(dir, 'tmp', `${key}.${randomBytes(6).toString('hex')}`);
    const url = `${this.serverUrl}/${org}/${repo}.git`;
    try {
      const steps: Array<[string[], string]> = [
        [['init', '--quiet', '--template=', tmp], 'git init'],
        [['-C', tmp, 'config', 'remote.origin.url', url], 'git config'],
        [['-C', tmp, 'config', 'zoekt.name', key], 'git config'],
      ];
      for (const [args, what] of steps) {
        const r = await this.exec('git', args, env, REF_LIMITS.fetchTimeoutMs);
        if (r.code !== 0) throw (new RefError('fetch_failed', `fetching ${ref} of ${org}/${repo} failed: ${this.gitFail(r, token, what)}.`));
      }
      const f = await this.exec('git', ['-C', tmp, '-c', 'protocol.version=2', 'fetch', '--quiet', '--depth=1', '--no-tags', 'origin', sha], env, REF_LIMITS.fetchTimeoutMs);
      if (f.code !== 0) {
        const msg = this.gitFail(f, token, 'git fetch');
        if (!f.timedOut && /not our ref|couldn't find remote ref|unadvertised object|did not match any/i.test(f.stderr)) {
          throw (new RefError('unknown_ref', `unknown ref "${ref}" in ${org}/${repo}: GitHub has no branch, tag or commit of that name.`));
        }
        if (!f.timedOut && token && /\b40[13]\b|Authentication failed|Invalid username or token|Bad credentials/i.test(f.stderr)) this.creds.invalidate(org);
        throw (new RefError('fetch_failed', `fetching ${ref} of ${org}/${repo} failed: ${msg}.`));
      }
      const c = await this.exec('git', ['-C', tmp, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', sha], env, REF_LIMITS.fetchTimeoutMs);
      if (c.code !== 0) throw (new RefError('fetch_failed', `fetching ${ref} of ${org}/${repo} failed: ${this.gitFail(c, token, 'git checkout')}.`));
      const h = await this.exec('git', ['-C', tmp, 'rev-parse', 'HEAD'], env, REF_LIMITS.fetchTimeoutMs);
      if (h.code !== 0 || h.stdout.trim() !== sha) {
        throw (new RefError('fetch_failed', `fetching ${ref} of ${org}/${repo} failed: the checkout is not commit ${sha.slice(0, 12)}.`));
      }
      const final = join(dir, 'trees', key);
      await rename(tmp, final).catch(async (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e;
        await this.rm(final);
        await rename(tmp, final);
      });
      const entry: Entry = {
        key, folder: spec.folder, org, repo, sha, dir: final, id: null, bytes: await treeBytes(final),
        lastUsed: this.now(), leases: new Map(), indexed: false,
      };
      this.entries.set(key, entry);
      this.log(`[ref-cache] fetched ${org}/${repo}@${sha.slice(0, 12)} for "${ref}" (${mb(entry.bytes)} MB, ${Math.round((this.now() - t0) / 100) / 10} s)`);
      return entry;
    } catch (e) {
      await this.rm(tmp).catch(() => {});
      if (e instanceof RefError) throw e;
      throw new RefError('fetch_failed', `fetching ${ref} of ${org}/${repo} failed: ${this.redact((e as Error).message, token)}.`);
    }
  }

  // ----------------------------------------------------------------- index --

  private async indexEntry(entry: Entry, spec: Spec): Promise<void> {
    const zdir = join(this.dir!, 'zoekt');
    const id = ++this.nextId;
    const failed = async (msg: string): Promise<never> => {
      await this.removeShards(id).catch(() => {});
      throw new RefError('index_failed', `indexing ${spec.ref} of ${entry.folder} failed: ${msg}. read_file and list_tree work at this ref; retry grep later.`);
    };
    const env = this.gitEnv(null);
    const r = await this.exec(this.zoektBin, [
      '-allow_missing_branches', '-index', zdir, '-max_trigram_count', '20000', '-file_limit', String(this.fileLimit),
      '-branches', 'HEAD', '-tenant_id', '1', '-repo_id', String(id), '-shard_prefix_override', `r_${id}`, entry.dir,
    ], env, REF_LIMITS.indexTimeoutMs);
    if (r.timedOut) return failed(`zoekt-git-index timed out after ${Math.round(REF_LIMITS.indexTimeoutMs / 1000)} s`);
    if (r.code !== 0) {
      const text = this.redact(r.stderr.trim() || `exit ${r.code}`, null).replace(/\s+/g, ' ');
      return failed(text.length > 300 ? `${text.slice(0, 300)}...` : text);
    }
    const listed = await this.waitListed(entry.key);
    if (!listed) return failed(`the ref index server at ${this.zoektAddr} did not list ${entry.key} within ${Math.round(REF_LIMITS.listedWaitMs / 1000)} s`);
    entry.id = id;
    entry.indexed = true;
    entry.bytes = await treeBytes(entry.dir) + await this.shardBytes(id);
  }

  private async waitListed(key: string): Promise<boolean> {
    this.zoektClient ??= new ZoektClient(this.zoektAddr);
    const until = Date.now() + REF_LIMITS.listedWaitMs;
    for (;;) {
      try {
        const ms = Math.max(1, Math.min(2000, until - Date.now()));
        const { repos } = decodeListResponse(await this.zoektClient.list(encodeListRequest(), { deadline: Date.now() + ms, timeoutMs: ms }));
        if (repos.some((r) => folderFromSource(r.source, r.name) === key)) return true;
      } catch { /* not up yet, or loading */ }
      if (Date.now() >= until) return false;
      await new Promise((res) => setTimeout(res, REF_LIMITS.listPollMs));
    }
  }

  private async shardFiles(id: number): Promise<string[]> {
    try { return (await readdir(join(this.dir!, 'zoekt'))).filter((n) => n.startsWith(`r_${id}_`)); } catch { return []; }
  }

  private async shardBytes(id: number): Promise<number> {
    let total = 0;
    for (const n of await this.shardFiles(id)) { try { total += (await lstat(join(this.dir!, 'zoekt', n))).size; } catch { /* gone */ } }
    return total;
  }

  private async removeShards(id: number): Promise<void> {
    for (const n of await this.shardFiles(id)) await this.rm(join(this.dir!, 'zoekt', n));
  }

  // -------------------------------------------------------------- eviction --

  /** Removes unleased entries unused for maxAgeMs, then the least recently used while the total is over the limit. One pass at a time. */
  evict(): Promise<void> {
    this.evicting = this.evicting.then(() => this.evictPass());
    return this.evicting;
  }

  private async evictPass(): Promise<void> {
    const t = this.now();
    for (const e of this.entries.values()) this.purgeLeases(e);
    for (const e of [...this.entries.values()]) {
      if (e.leases.size === 0 && t - e.lastUsed > REF_LIMITS.maxAgeMs) await this.remove(e, 'unused for over 24 h');
    }
    let total = 0;
    for (const e of this.entries.values()) total += e.bytes;
    if (total <= this.maxBytes) { this.overLimitLogged = false; return; }
    const lru = [...this.entries.values()].filter((e) => e.leases.size === 0).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const e of lru) {
      if (total <= this.maxBytes) break;
      // An earlier removal awaited: a call may have leased this entry since the list was picked.
      if (this.entries.get(e.key) !== e || e.leases.size > 0) continue;
      total -= e.bytes;
      await this.remove(e, 'over the size limit');
    }
    if (total > this.maxBytes && !this.overLimitLogged) {
      this.overLimitLogged = true;
      this.log(`[ref-cache] ${mb(total)} MB cached, over the ${mb(this.maxBytes)} MB limit: every remaining entry is in use`);
    }
  }

  private remove(e: Entry, why: string): Promise<void> {
    this.entries.delete(e.key); // no new lease from here on
    const p = (async () => {
      if (e.id !== null) await this.removeShards(e.id); // Zoekt unloads them before the files go
      await this.rm(e.dir);
      this.log(`[ref-cache] evicted ${e.key} (${why}, ${mb(e.bytes)} MB)`);
    })().catch((err: unknown) => this.log(`[ref-cache] removing ${e.key} failed: ${(err as Error).message}`))
      .finally(() => { this.removing.delete(e.key); });
    this.removing.set(e.key, p);
    return p;
  }
}

/** A RefCache from the environment (the three CODE_SEARCH_REF_* settings, the GITHUB_* ones, CODE_SEARCH_ZOEKT_*). */
export function refCacheFromEnv(env: NodeJS.ProcessEnv = process.env, shared?: { creds: GitHubCredentials; client: Pick<GitHubClient, 'resolveRef'> }): RefCache {
  const creds = shared?.creds ?? credentialsFromEnv(env);
  const max = Number(env.CODE_SEARCH_REF_CACHE_MAX_BYTES);
  const fileLimit = Number(env.CODE_SEARCH_ZOEKT_FILE_LIMIT);
  return new RefCache({
    dir: env.CODE_SEARCH_REF_CACHE_DIR || null,
    creds,
    client: shared?.client ?? new GitHubClient(creds, { apiUrl: env.GITHUB_API_URL || undefined }),
    zoektAddr: env.CODE_SEARCH_REF_ZOEKT_ADDR || '127.0.0.1:6071',
    fileLimit: Number.isInteger(fileLimit) && fileLimit > 0 ? fileLimit : 2097152,
    maxBytes: Number.isFinite(max) && max > 0 ? max : undefined,
    serverUrl: env.GITHUB_SERVER_URL || undefined,
    zoektOn: !!env.CODE_SEARCH_ZOEKT_INDEX_DIR,
  });
}
