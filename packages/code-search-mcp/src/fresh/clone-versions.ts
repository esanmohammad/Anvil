/**
 * Versioned clones (CODE_SEARCH_FRESH_CLONES=1): each repo
 * folder under the clone root is a relative symlink to one version directory
 * under `.versions/<folder>/<n>-<sha12>`. An update builds the next version
 * beside the current one (working tree and objects hard-linked, the rest of
 * .git copied), fetches and checks out there, and switches the link with one
 * rename(2), so a reader that resolved the link sees one whole version and
 * never waits. Writers (the poller, the clone-update CLI, the sync's Zoekt
 * index) take a per-repo lock directory first. Retired versions are deleted
 * only after FRESH_LIMITS.retiredKeepMs and never while an index run is going.
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { retryEinval } from '../fs-retry.js';
import { parseOrigin } from '../repo-identity.js';
import { redactToken, runNice, runTimed, type RunFn } from '../git-exec.js';

/** Mutable only so tests can reach them with small inputs. */
export const FRESH_LIMITS = {
  /** Clone updates at once (poller). */
  fetchConcurrency: 4,
  /** zoekt-git-index runs at once (poller). */
  zoektConcurrency: 2,
  /** Updates per org and cycle; the rest wait for the next cycle. */
  maxSwapsPerCycle: 50,
  /** Kill a copy, fetch or checkout after this long. */
  fetchTimeoutMs: 300_000,
  /** Kill zoekt-git-index after this long. */
  zoektTimeoutMs: 300_000,
  /** How long to wait for the web server to list the new commit. */
  zoektListedWaitMs: 15_000,
  /** Poll interval for that. */
  zoektListPollMs: 200,
  /** A lock (or a tmp-* directory) older than this is taken for left over by a dead writer. */
  lockStaleMs: 900_000,
  /** A retired version is kept this long (readers pinned to it finish). */
  retiredKeepMs: 600_000,
  /** Repos per GraphQL page. */
  pageSize: 100,
  /** Pages per org and cycle (60 = 6,000 repos). */
  maxPages: 60,
  /** Wait between two pages. */
  pageGapMs: 500,
  /** Share of the GraphQL limit the poller may spend per window. */
  pollerShareOfLimit: 0.15,
  /** First back-off after a failed cycle; doubles per failure in a row. */
  backoffBaseMs: 120_000,
  backoffMaxMs: 1_800_000,
  /** Least time between two garbage collections. */
  gcEveryMs: 60_000,
};

export const VERSIONS = '.versions';
export const LOCKS = '.locks';

/** Commit name of a version directory for a repo with no commit (empty repo). */
const NO_COMMIT = '000000000000';
const VERSION_RE = /^(\d+)-([0-9a-f]{12})$/;

/** What the layout keeps in the clone root besides clone folders: the version and lock
 *  directories, the repo-meta file (and its temp), and the entrypoint's link temps
 *  (`.<folder>.lnk-<n>`). A repo folder may start with a dot (`.github-private`). */
const LINK_TEMP = /^\..+\.lnk-[0-9a-f]+$/;

/** A folder name a writer may touch: one path segment, none of the layout's own names. */
export function validFolder(folder: string): boolean {
  return folder.length > 0 && folder.length <= 255 && !/[/\\\0]/.test(folder)
    && folder !== '.' && folder !== '..' && folder !== VERSIONS && folder !== LOCKS
    && !folder.startsWith('.repo-meta.tsv') && !LINK_TEMP.test(folder);
}

// ------------------------------------------------------------------ reads --

const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

async function readText(path: string): Promise<string | null> {
  try { return await retryEinval(() => readFile(path, 'utf-8')); } catch { return null; }
}

/** HEAD of a clone read from its files (no git process): commit ('' = none) and branch (absent when detached). */
export async function readHead(dir: string): Promise<{ commit: string; branch?: string } | null> {
  const gitDir = join(dir, '.git');
  const head = (await readText(join(gitDir, 'HEAD')))?.trim();
  if (head === undefined) return null;
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (!ref) return { commit: HEX.test(head) ? head.toLowerCase() : '' };
  const branch = ref[1];
  if (!branch.split('/').includes('..')) {
    const loose = (await readText(join(gitDir, 'refs', 'heads', branch)))?.trim();
    if (loose && HEX.test(loose)) return { commit: loose.toLowerCase(), branch };
  }
  const packed = (await readText(join(gitDir, 'packed-refs'))) ?? '';
  for (const line of packed.split('\n')) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/i.exec(line.trim());
    if (m && m[2] === `refs/heads/${branch}`) return { commit: m[1].toLowerCase(), branch };
  }
  return { commit: '', branch };
}

/** "org/repo" of the clone's origin, as written (null when it has none GitHub-shaped). */
export async function readOrigin(dir: string): Promise<{ org: string; repo: string } | null> {
  const config = await readText(join(dir, '.git', 'config'));
  const url = config ? /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1] : undefined;
  const o = url ? parseOrigin(url) : null;
  return o ? { org: o.org, repo: o.repo } : null;
}

// ------------------------------------------------------------------ locks --

export type LockOwner = 'poller' | 'sync';
export interface RepoLock {
  release(): Promise<void>;
  /** Whether the lock is still ours: a lock held past lockStaleMs may have been taken over. */
  held(): Promise<boolean>;
}

function ownerAge(text: string | null, fallbackMs: number, now: number): number {
  const iso = text?.trim().split(/\s+/)[2];
  const t = iso ? Date.parse(iso) : NaN;
  return now - (Number.isNaN(t) ? fallbackMs : t);
}

/**
 * Removes the lock at `dir` if it is older than lockStaleMs. Atomic against
 * another writer doing the same: the lock is renamed aside first, and put back
 * if what was renamed is not the stale lock that was read.
 */
async function removeIfStale(root: string, dir: string, now: number): Promise<boolean> {
  const seen = await readText(join(dir, 'owner'));
  let mtime: number;
  try { mtime = (await stat(dir)).mtimeMs; } catch { return true; }
  if (ownerAge(seen, mtime, now) < FRESH_LIMITS.lockStaleMs) return false;
  const tomb = join(root, LOCKS, `.stale-${randomBytes(6).toString('hex')}`);
  try { await rename(dir, tomb); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
  if ((await readText(join(tomb, 'owner'))) !== seen) {
    // Another writer replaced the stale lock in between: give its lock back.
    await rename(tomb, dir).catch(() => rm(tomb, { recursive: true, force: true }));
    return false;
  }
  await rm(tomb, { recursive: true, force: true });
  return true;
}

/** The repo's writer lock (`mkdir <root>/.locks/<folder>`), or null when another writer holds it. */
export async function tryLock(root: string, folder: string, owner: LockOwner, now: () => number = Date.now): Promise<RepoLock | null> {
  if (!validFolder(folder)) throw new Error(`not a repo folder: ${JSON.stringify(folder)}`);
  await mkdir(join(root, LOCKS), { recursive: true });
  const dir = join(root, LOCKS, folder);
  const text = `${owner} ${process.pid} ${new Date(now()).toISOString()} ${randomBytes(4).toString('hex')}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (attempt === 0 && await removeIfStale(root, dir, now())) continue;
      return null;
    }
    try { await writeFile(join(dir, 'owner'), text); } catch (e) { await rm(dir, { recursive: true, force: true }); throw e; }
    return {
      // Only our own lock: a lock taken over as stale belongs to its new owner.
      release: async () => { if ((await readText(join(dir, 'owner'))) === text) await rm(dir, { recursive: true, force: true }); },
      held: async () => (await readText(join(dir, 'owner'))) === text,
    };
  }
  return null;
}

/** Removes every lock whose owner is `owner` (at start: a lock of ours is left over by a dead process). */
export async function removeOwnLocks(root: string, owner: LockOwner): Promise<number> {
  let n = 0;
  let names: string[];
  try { names = await readdir(join(root, LOCKS)); } catch { return 0; }
  for (const name of names) {
    const text = await readText(join(root, LOCKS, name, 'owner'));
    if (text?.startsWith(`${owner} `)) { await rm(join(root, LOCKS, name), { recursive: true, force: true }); n++; }
  }
  return n;
}

/** Start-up: tmp-* versions of unlocked repos and left-over link temps (`.<folder>.lnk-*`) are removed. */
export async function cleanLeftovers(root: string): Promise<number> {
  let n = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (/^\..+\.lnk-[0-9a-f]+$/.test(name)) { await rm(join(root, name), { force: true }); n++; }
  }
  for (const folder of await readdir(join(root, VERSIONS)).catch(() => [] as string[])) {
    const lock = await stat(join(root, LOCKS, folder)).then(() => true, () => false);
    if (lock) continue;
    for (const name of await readdir(join(root, VERSIONS, folder)).catch(() => [] as string[])) {
      if (name.startsWith('tmp-')) { await rm(join(root, VERSIONS, folder, name), { recursive: true, force: true }); n++; }
    }
  }
  return n;
}

// ----------------------------------------------------------------- update --

/** When each version path was last seen in use (the link's target) or retired; read by gcVersions. */
export const versionSeen = new Map<string, number>();

export interface UpdateSpec {
  root: string;
  folder: string;
  /** Poller: the commit to fetch and check out on `branch`. Absent (sync): origin's HEAD, current branch kept. */
  oid?: string;
  branch?: string;
  /** What `git fetch` fetches from (the origin URL, or GITHUB_SERVER_URL/org/repo.git). */
  fetchUrl: string;
  env: Record<string, string>;
  /** Only for redacting it from errors. */
  token?: string | null;
  run?: RunFn;
  now?: () => number;
  /** The writer's lock: checked again right before the link moves, since a lock held past lockStaleMs is taken over. */
  lock?: Pick<RepoLock, 'held'>;
  /** Absolute time (ms) after which the update is discarded; keep it below lockStaleMs after the lock was taken. */
  deadline?: number;
  /** Test hooks: called after the copy, and after the version is renamed into place (before the link moves). */
  hooks?: { afterCopy?: (tmp: string) => Promise<void> | void; beforeLink?: (version: string) => Promise<void> | void };
}

export interface UpdateResult {
  outcome: 'advanced' | 'same';
  from: string;
  to: string;
  /** The new version directory (absolute; = the old one when same). */
  version: string;
  copyMs: number;
  fetchMs: number;
}

export class UpdateError extends Error {}

const GIT_QUIET = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.trustctime=false'];

/**
 * One update of a versioned clone; the caller holds the repo's lock.
 * Any failure removes the new directory and leaves the link as it was.
 */
export async function updateClone(spec: UpdateSpec): Promise<UpdateResult> {
  const { root, folder, env } = spec;
  const run = spec.run ?? runNice;
  const now = spec.now ?? Date.now;
  if (!validFolder(folder)) throw new UpdateError(`not a repo folder: ${JSON.stringify(folder)}`);
  if (spec.oid !== undefined && !/^[0-9a-f]{40}$/.test(spec.oid)) throw new UpdateError(`not a commit: ${spec.oid}`);
  if (spec.branch !== undefined && !/^[A-Za-z0-9._/-]+$/.test(spec.branch)) throw new UpdateError(`not a branch name: ${spec.branch}`);
  const link = join(root, folder);
  if (!(await lstat(link)).isSymbolicLink()) throw new UpdateError(`${folder} is not a versioned clone (no link)`);
  const cur = await realpath(link);
  const vdir = join(root, VERSIONS, folder);
  const before = (await readHead(cur))?.commit ?? '';
  const fail = (what: string, r: { code: number | null; stderr: string; timedOut: boolean }): never => {
    if (r.timedOut) throw new UpdateError(`${what} timed out after ${Math.round(FRESH_LIMITS.fetchTimeoutMs / 1000)} s`);
    const text = redactToken(r.stderr.trim() || `${what} exited with ${r.code}`, spec.token ?? null).replace(/\s+/g, ' ');
    throw new UpdateError(text.length > 300 ? `${text.slice(0, 300)}...` : text);
  };
  const overDeadline = (): void => {
    if (spec.deadline !== undefined && now() > spec.deadline) throw new UpdateError(`the update of ${folder} ran past its time limit; discarded before the lock goes stale`);
  };
  const git = async (what: string, cwd: string, args: string[]) => {
    const r = await runTimed(run, 'git', ['-C', cwd, ...GIT_QUIET, ...args], env, FRESH_LIMITS.fetchTimeoutMs);
    if (r.code !== 0) fail(what, r);
    return r;
  };

  // Sync: nothing to copy when origin's HEAD is the clone's.
  if (spec.oid === undefined && before) {
    const r = await runTimed(run, 'git', ['-C', cur, 'ls-remote', '--', spec.fetchUrl, 'HEAD'], env, FRESH_LIMITS.fetchTimeoutMs);
    const remote = r.code === 0 ? /^([0-9a-f]{40})\s+HEAD$/m.exec(r.stdout)?.[1] : undefined;
    if (remote === before) return { outcome: 'same', from: before, to: before, version: cur, copyMs: 0, fetchMs: 0 };
  }

  await mkdir(vdir, { recursive: true });
  const tmp = join(vdir, `tmp-${randomBytes(6).toString('hex')}`);
  let final: string | null = null;
  try {
    // 1. Copy: the working tree and .git/objects as hard links, the rest of .git as real copies.
    const t0 = now();
    await mkdir(join(tmp, '.git'), { recursive: true });
    const top = (await readdir(cur)).filter((n) => n !== '.git');
    const cp = async (args: string[]) => {
      const r = await runTimed(run, 'cp', args, env, FRESH_LIMITS.fetchTimeoutMs);
      if (r.code !== 0) fail('copy', r);
    };
    if (top.length) await cp(['-al', ...top.map((n) => join(cur, n)), `${tmp}/`]);
    const gitEntries = (await readdir(join(cur, '.git'))).filter((n) => n !== 'objects');
    if (gitEntries.length) await cp(['-a', ...gitEntries.map((n) => join(cur, '.git', n)), `${join(tmp, '.git')}/`]);
    await cp(['-al', join(cur, '.git', 'objects'), `${join(tmp, '.git')}/`]);
    const copyMs = now() - t0;
    await spec.hooks?.afterCopy?.(tmp);
    overDeadline();

    // 2. Fetch and check out.
    const t1 = now();
    if (spec.oid !== undefined) {
      await git('git fetch', tmp, ['-c', 'protocol.version=2', 'fetch', '--quiet', '--depth=1', '--no-tags', '--', spec.fetchUrl, spec.oid]);
      const branch = spec.branch ?? (await readHead(cur))?.branch ?? 'main';
      await git('git checkout', tmp, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--force', '-B', branch, spec.oid]);
    } else {
      const f = await runTimed(run, 'git', ['-C', tmp, ...GIT_QUIET, 'fetch', '--quiet', '--depth=1', '--no-tags', '--', spec.fetchUrl, 'HEAD'], env, FRESH_LIMITS.fetchTimeoutMs);
      if (f.code !== 0) {
        // An empty repo has no HEAD to fetch: not a failure.
        if (!f.timedOut && /couldn't find remote ref HEAD/.test(f.stderr)) {
          const ls = await runTimed(run, 'git', ['-C', tmp, 'ls-remote', '--', spec.fetchUrl], env, FRESH_LIMITS.fetchTimeoutMs);
          if (ls.code === 0 && ls.stdout.trim() === '') {
            await rm(tmp, { recursive: true, force: true });
            return { outcome: 'same', from: before, to: before, version: cur, copyMs, fetchMs: now() - t1 };
          }
        }
        fail('git fetch', f);
      }
      await git('git reset', tmp, ['reset', '--hard', '--quiet', 'FETCH_HEAD']);
    }
    const fetchMs = now() - t1;
    overDeadline();

    // 3. The checkout is the commit asked for.
    const h = await git('git rev-parse', tmp, ['rev-parse', 'HEAD']);
    const after = h.stdout.trim();
    if (spec.oid !== undefined && after !== spec.oid) throw new UpdateError(`the checkout is ${after.slice(0, 12)}, not ${spec.oid.slice(0, 12)}`);
    if (after === before) {
      await rm(tmp, { recursive: true, force: true });
      return { outcome: 'same', from: before, to: after, version: cur, copyMs, fetchMs };
    }

    // 4. Rename into place, then move the link with one rename(2).
    let n = 0;
    for (const name of await readdir(vdir)) {
      const m = VERSION_RE.exec(name);
      if (m) n = Math.max(n, Number(m[1]));
    }
    const name = `${n + 1}-${(after || NO_COMMIT).slice(0, 12)}`;
    final = join(vdir, name);
    await rename(tmp, final);
    versionSeen.set(final, now());
    await spec.hooks?.beforeLink?.(final);
    // Still the writer? A lock held past lockStaleMs is taken over, and its new
    // owner may have moved the link already: moving it to this older version
    // would put the clone back.
    overDeadline();
    if (spec.lock && !(await spec.lock.held())) throw new UpdateError(`the writer lock of ${folder} was taken over; this update is discarded`);
    if ((await realpath(link).catch(() => '')) !== cur) throw new UpdateError(`${folder} was updated by another writer meanwhile; this update is discarded`);
    await switchLink(root, folder, name);

    // 5. The old version is retired now.
    versionSeen.set(cur, now());
    return { outcome: 'advanced', from: before, to: after, version: final, copyMs, fetchMs };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (final && (await realpath(link).catch(() => '')) !== final) await rm(final, { recursive: true, force: true }).catch(() => {});
    if (e instanceof UpdateError) throw e;
    throw new UpdateError(redactToken((e as Error).message, spec.token ?? null));
  }
}

/** Points `<root>/<folder>` at `.versions/<folder>/<name>` with one rename(2) of a new relative link over it. */
export async function switchLink(root: string, folder: string, name: string): Promise<void> {
  const tmpLink = join(root, `.${folder}.lnk-${randomBytes(6).toString('hex')}`);
  await symlink(join(VERSIONS, folder, name), tmpLink);
  try { await rename(tmpLink, join(root, folder)); } catch (e) { await rm(tmpLink, { force: true }); throw e; }
}

// --------------------------------------------------------------------- gc --

export interface GcResult { removed: number; versionsOnDisk: number }

/**
 * Deletes versions that are no link's target and were last in use at least
 * retiredKeepMs ago (a version first seen unused counts as retired then), never
 * while `indexing()`; folders left without a link (pruned) go the same way;
 * tmp-* directories older than lockStaleMs are deleted.
 */
export async function gcVersions(root: string, opts: { now?: () => number; indexing: () => boolean; log?: (line: string) => void }): Promise<GcResult> {
  const now = opts.now ?? Date.now;
  let removed = 0;
  let versionsOnDisk = 0;
  for (const folder of await readdir(join(root, VERSIONS)).catch(() => [] as string[])) {
    const vdir = join(root, VERSIONS, folder);
    let target: string | null = null;
    try {
      const l = join(root, folder);
      if ((await lstat(l)).isSymbolicLink()) target = resolve(root, await readlink(l));
    } catch { /* no link: pruned */ }
    let left = 0;
    for (const name of await readdir(vdir).catch(() => [] as string[])) {
      const p = join(vdir, name);
      if (name.startsWith('tmp-')) {
        const age = now() - (await stat(p).then((s) => s.mtimeMs, () => now()));
        if (age >= FRESH_LIMITS.lockStaleMs) { await rm(p, { recursive: true, force: true }); removed++; } else left++;
        continue;
      }
      if (!VERSION_RE.test(name)) { left++; continue; }
      versionsOnDisk++;
      if (p === target) { versionSeen.set(p, now()); left++; continue; }
      if (!versionSeen.has(p)) versionSeen.set(p, now());
      // Re-read right before deleting: an index run may have started since.
      if (now() - versionSeen.get(p)! >= FRESH_LIMITS.retiredKeepMs && !opts.indexing()) {
        await rm(p, { recursive: true, force: true });
        versionSeen.delete(p);
        versionsOnDisk--;
        removed++;
        opts.log?.(`[gc] removed ${folder}/${name}`);
      } else left++;
    }
    if (left === 0 && !target) await rmdir(vdir).catch(() => {});
  }
  return { removed, versionsOnDisk };
}

// ------------------------------------------------------------- conversion --

/**
 * Flag on: every clone folder (a directory with .git) becomes
 * `.versions/<folder>/<n>-<sha12>` with a relative link in its place. Idempotent.
 */
export async function convertLayout(root: string): Promise<number> {
  let n = 0;
  for (const folder of await readdir(root)) {
    if (!validFolder(folder)) continue;
    const p = join(root, folder);
    const st = await lstat(p);
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (!(await stat(join(p, '.git')).then((s) => s.isDirectory(), () => false))) continue;
    const sha12 = ((await readHead(p))?.commit || NO_COMMIT).slice(0, 12);
    const vdir = join(root, VERSIONS, folder);
    await mkdir(vdir, { recursive: true });
    let k = 1;
    for (const name of await readdir(vdir)) { const m = VERSION_RE.exec(name); if (m) k = Math.max(k, Number(m[1]) + 1); }
    const name = `${k}-${sha12}`;
    await rename(p, join(vdir, name));
    await symlink(join(VERSIONS, folder, name), p);
    n++;
  }
  return n;
}

/** Flag off: each link into .versions is replaced by its target; then .versions (retired and pruned versions) and .locks are removed. Idempotent. */
export async function unconvertLayout(root: string): Promise<number> {
  let n = 0;
  const versions = resolve(root, VERSIONS);
  for (const folder of await readdir(root)) {
    const p = join(root, folder);
    let target: string;
    try {
      if (!(await lstat(p)).isSymbolicLink()) continue;
      target = resolve(root, await readlink(p));
    } catch { continue; }
    if (dirname(dirname(target)) !== versions) continue;
    await rm(p, { force: true });
    await rename(target, p);
    n++;
  }
  await rm(join(root, VERSIONS), { recursive: true, force: true });
  await rm(join(root, LOCKS), { recursive: true, force: true });
  return n;
}

// -------------------------------------------------------------------- cli --

/**
 * `code-search-mcp clone-update --root <R> [--concurrency 8]`: the
 * sync's update of existing clones with the flag on. Folders on stdin, one per
 * line; per folder one line on stdout, `<folder><TAB>advanced|same|skipped-locked|failed <reason>`.
 * Fetches origin's HEAD with the token of GITHUB_TOKEN (token mode). Exit 0
 * unless the arguments are wrong (2).
 */
export async function cloneUpdateMain(argv: string[], io: { stdin?: NodeJS.ReadableStream; out?: (line: string) => void; env?: NodeJS.ProcessEnv; run?: RunFn } = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  let root: string | null = null;
  let concurrency = 8;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1] !== undefined) root = argv[++i];
    else if (argv[i] === '--concurrency' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')) concurrency = Math.min(Number(argv[++i]), 64);
    else { process.stderr.write(`clone-update: unknown or incomplete argument ${argv[i]}; usage: clone-update --root <dir> [--concurrency <n>] < folders\n`); return 2; }
  }
  if (!root) { process.stderr.write('clone-update: --root <dir> is required\n'); return 2; }
  const rootDir = resolve(root);
  const { credentialsFromEnv } = await import('../github/credentials.js');
  const { gitEnv } = await import('../git-exec.js');
  const { scrub } = await import('../github/common.js');
  const { tmpdir } = await import('node:os');
  const creds = credentialsFromEnv(env, { log: () => {} });
  const serverUrl = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');

  let text = '';
  for await (const chunk of io.stdin ?? process.stdin) text += chunk.toString();
  const folders = [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];

  const one = async (folder: string): Promise<string> => {
    if (!validFolder(folder)) return 'failed not a repo folder name';
    let lock: RepoLock | null;
    try { lock = await tryLock(rootDir, folder, 'sync'); } catch (e) { return `failed ${scrub((e as Error).message)}`; }
    if (!lock) return 'skipped-locked';
    let token: string | null = null;
    try {
      const origin = await readOrigin(join(rootDir, folder));
      if (!origin) return 'failed no GitHub origin in .git/config';
      if (serverUrl.startsWith('https:')) token = (await creds.tokenFor(origin.org))?.token ?? null;
      const r = await updateClone({
        root: rootDir, folder, fetchUrl: `${serverUrl}/${origin.org}/${origin.repo}.git`, token, run: io.run,
        lock, deadline: Date.now() + Math.floor(FRESH_LIMITS.lockStaleMs * 2 / 3),
        env: gitEnv({ home: join(tmpdir(), 'code-search-git-home'), serverUrl, token }),
      });
      return r.outcome;
    } catch (e) {
      return `failed ${redactToken((e as Error).message, token).replace(/\s+/g, ' ')}`;
    } finally {
      await lock.release().catch(() => {});
    }
  };

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, folders.length) }, async () => {
    while (next < folders.length) {
      const folder = folders[next++];
      out(`${folder}\t${await one(folder)}`);
    }
  }));
  return 0;
}
