/**
 * The files git tracks at HEAD of a clone, for list_tree and read_file: what
 * is untracked or ignored on disk is not part of the repo. One `git ls-tree`
 * per (real clone directory, HEAD commit), kept in a small LRU; callers
 * asking for the same key at once share one run. Null when git cannot say
 * (not a repo, no commit, a git error): the caller then uses the working tree.
 */

import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { retryEinval } from '../fs-retry.js';
import { gitEnv, runNice, runTimed } from '../git-exec.js';
import { metrics } from '../observability/metrics.js';

export interface Tracked {
  /** Repo-relative paths of regular files and symlinks. */
  files: Set<string>;
  /** Every proper prefix of a file or submodule path. */
  dirs: Set<string>;
  /** Submodule paths (gitlinks): never listed, and a path naming one is still told apart from a missing path. */
  submodules: Set<string>;
}

/** Entries kept. */
const CACHE_MAX = 32;
const LS_TREE_TIMEOUT_MS = 10_000;
/** The listing of a very large repo (millions of paths) is not kept: the working tree is listed instead. */
const LS_TREE_MAX_CHARS = 256 * 1024 * 1024;
const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Why git could not give the list. */
type Reason = 'timeout' | 'spawn_error' | 'git_error' | 'no_commit' | 'output_cap';

const cache = new Map<string, Promise<Tracked | Reason>>();
/** Keys that could not be built, and until when that is remembered: an empty or broken repo does not run git on every call. */
const NEGATIVE_TTL_MS = 30_000;
const NEGATIVE_MAX = 1000;
const failed = new Map<string, { until: number; reason: Reason }>();
const warned = new Set<string>();

/** Tests only: git processes started by this module. */
export const GIT_RUNS = { count: 0 };

/** The call lists the working tree: counted every time, said once per clone directory (only for a directory that has a .git). */
function fallback(dir: string, reason: Reason): null {
  if (!existsSync(join(dir, '.git'))) return null;
  metrics.filesTrackedFallback.inc({ reason });
  if (!warned.has(dir)) {
    warned.add(dir);
    console.error(`[file-tools] ${dir}: git could not list the tracked files (${reason}); list_tree and read_file fall back to the working tree for it`);
  }
  return null;
}

/** What `git ls-tree -r -z --full-tree` printed (`<mode> <type> <sha>\t<path>\0` per entry): blobs are files, submodules (type commit) are kept apart. */
export function parseLsTree(out: string): Tracked {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const submodules = new Set<string>();
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const type = rec.slice(0, tab).split(' ')[1];
    const path = (' ' + rec.slice(tab + 1)).slice(1); // a copy: the sets must not keep git's whole output alive
    if (type === 'commit') submodules.add(path);
    else if (type === 'blob') files.add(path);
    else continue;
    // git has the trees above a submodule too: a directory holding only one is a directory.
    for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) {
      const dir = path.slice(0, i);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  return { files, dirs, submodules };
}

/** HEAD's commit from plain file reads (HEAD, the loose ref, packed-refs); null when they do not say (a worktree's .git file, no commit). */
export async function headFromFiles(dir: string): Promise<string | null> {
  const gitDir = join(dir, '.git');
  try {
    const head = (await readFile(join(gitDir, 'HEAD'), 'utf-8')).trim();
    if (HEX.test(head)) return head.toLowerCase();
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    if (!ref || ref.split('/').includes('..')) return null;
    const loose = (await readFile(join(gitDir, ref), 'utf-8').catch(() => '')).trim();
    if (HEX.test(loose)) return loose.toLowerCase();
    for (const line of (await readFile(join(gitDir, 'packed-refs'), 'utf-8').catch(() => '')).split('\n')) {
      const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/i.exec(line.trim());
      if (m && m[2] === ref) return m[1].toLowerCase();
    }
  } catch { /* no readable HEAD */ }
  return null;
}

/** `git <args>` in the real clone directory: no lazy fetch (a partial clone is never asked for blobs), never a repo above it. */
function git(dir: string, args: string[], outCap?: number, timeoutMs = LS_TREE_TIMEOUT_MS) {
  GIT_RUNS.count++;
  const env = {
    ...gitEnv({ home: join(tmpdir(), 'code-search-git-home'), serverUrl: '', token: null }),
    GIT_NO_LAZY_FETCH: '1',
    GIT_CEILING_DIRECTORIES: dirname(dir),
  };
  return runTimed(runNice, 'git', args, env, timeoutMs, dir, outCap);
}

async function load(dir: string, sha: string): Promise<Tracked | Reason> {
  const r = await git(dir, ['ls-tree', '-r', '-z', '--full-tree', sha], LS_TREE_MAX_CHARS);
  if (r.timedOut) return 'timeout';
  if (r.code === null) return 'spawn_error';
  if (r.code !== 0) return 'git_error';
  if (r.stdout.length >= LS_TREE_MAX_CHARS) return 'output_cap';
  return parseLsTree(r.stdout);
}

function remember(key: string, reason: Reason): void {
  failed.set(key, { until: Date.now() + NEGATIVE_TTL_MS, reason });
  while (failed.size > NEGATIVE_MAX) failed.delete(failed.keys().next().value!);
}

/**
 * The tracked files and directories at HEAD of the clone at `path` (a folder
 * name's link may be re-pointed by a sync: the key is its real directory and
 * HEAD, so another version or another commit is never served from an old set).
 * Null when git cannot say: the caller lists the working tree.
 */
export async function trackedAt(path: string): Promise<Tracked | null> {
  let dir = path;
  try {
    dir = await retryEinval(() => realpath(path));
    let sha = await headFromFiles(dir);
    if (!sha) {
      const noHead = `${dir}\0none`;
      const no = failed.get(noHead);
      if (no && no.until > Date.now()) return fallback(dir, no.reason);
      const r = await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
      sha = r.code === 0 ? r.stdout.trim() : null;
      if (!sha || !HEX.test(sha)) {
        const reason: Reason = r.timedOut ? 'timeout' : r.code === null ? 'spawn_error' : 'no_commit';
        remember(noHead, reason);
        return fallback(dir, reason);
      }
    }
    const key = `${dir}\0${sha}`;
    const bad = failed.get(key);
    if (bad && bad.until > Date.now()) return fallback(dir, bad.reason);
    let hit = cache.get(key);
    if (hit) {
      cache.delete(key); // most recently used last
    } else {
      const started = load(dir, sha).catch((): Reason => 'spawn_error');
      hit = started;
      // A failure is not kept in the cache, only remembered for a while.
      started.then((v) => {
        if (typeof v !== 'string') return;
        if (cache.get(key) === started) cache.delete(key);
        remember(key, v);
      });
    }
    cache.set(key, hit);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    const v = await hit;
    return typeof v === 'string' ? fallback(dir, v) : v;
  } catch {
    return fallback(dir, 'spawn_error');
  }
}

const COMMIT_DATE_TIMEOUT_MS = 3_000;
const COMMIT_DATES_MAX = 2_000;
const commitDates = new Map<string, string>();

/**
 * The committer date of `sha` (ISO 8601 UTC) from the clone at `path`'s own
 * git objects, no network; null when git cannot say. Kept per sha, since a
 * commit never changes; a failure is not kept.
 */
export async function commitDateAt(path: string, sha: string): Promise<string | null> {
  const hit = commitDates.get(sha);
  if (hit) {
    commitDates.delete(sha); // most recently used last
    commitDates.set(sha, hit);
    return hit;
  }
  if (!HEX.test(sha)) return null;
  try {
    const dir = await retryEinval(() => realpath(path));
    const r = await git(dir, ['show', '-s', '--format=%cI', sha], 256, COMMIT_DATE_TIMEOUT_MS);
    const out = r.stdout.trim();
    if (r.code !== 0 || r.timedOut || !out) return null;
    const ms = Date.parse(out);
    if (Number.isNaN(ms)) return null;
    const date = new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    commitDates.set(sha, date);
    while (commitDates.size > COMMIT_DATES_MAX) commitDates.delete(commitDates.keys().next().value!);
    return date;
  } catch {
    return null;
  }
}
