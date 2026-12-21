/**
 * File tools — read_file and list_tree over the repo clones, served only with
 * CODE_SEARCH_FILE_TOOLS=1 (off: not listed, not served).
 *
 * They read the clone root directly (CODE_SEARCH_SOURCES_DIR, else the
 * directory the last index run read), not the index. A path never leaves its
 * repo, `.git` is never listed or served, and symlinks are never followed: a
 * symlink reads as its target path, as in git, on GitHub and in the grep
 * index, and one pointing outside the repo is refused. A clone folder that
 * resolves outside the clone root (a symlinked folder) is refused too.
 */

import cluster from 'node:cluster';
import { constants, existsSync, statSync, type Dirent } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { retryEinval } from '../fs-retry.js';
import { isUtf8 } from 'node:buffer';
import { extname, join, posix, sep } from 'node:path';
import { discoverRepos, langFromExt } from '@esankhan3/anvil-knowledge-core';
import type { ServerContext } from '../server.js';
import { parseOrigin, permalink, repoIdentity, repoIdentityAt, treeLink, type RepoIdentity as GitHubIdentity } from '../repo-identity.js';
import { metrics } from '../observability/metrics.js';
import { githubClient, githubCredentials } from '../github/shared.js';
import { RefError, refCacheFromEnv, type RefLease, type RefStore, type RefTarget } from '../ref-cache.js';
import { WorkerRefStore } from '../ref-pool.js';
import { commitDateAt, headFromFiles, trackedAt, type Tracked } from './tracked-files.js';
import { BusyError, ConcurrencyGate, GrepError } from '../zoekt/index.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Per-call bounds. Mutable only so tests can reach them with small inputs. */
export const FILE_LIMITS = {
  /** Lines one read_file call returns at most. */
  maxLines: 2000,
  /** File bytes one read_file call returns at most: grep_code's 50,000-token ceiling at ~4 bytes a token. */
  maxReadBytes: 200_000,
  /** Characters of entries one list_tree call returns at most (the same ceiling). */
  maxTreeChars: 200_000,
  /** Wall-clock limit of one call. */
  timeoutMs: 10_000,
  /**
   * File-tool calls running at once in this process (each holds at most a
   * read's bytes or a walk's listings), and waiting beyond that before "busy"
   * (a waiting call holds nothing; its wait counts against timeoutMs).
   */
  concurrency: 8,
  queue: 64,
};

export const fileToolsEnabled = (): boolean => process.env.CODE_SEARCH_FILE_TOOLS === '1';

// ---------------------------------------------------------------------------
// Refs: the ref cache of this process
// ---------------------------------------------------------------------------

let localStore: RefStore | null = null;
let workerStore: WorkerRefStore | null = null;
let storeOverride: RefStore | null = null;

/**
 * The ref cache of this process, built from the environment and started once
 * (it wipes what a previous run left): the one the cluster primary serves to
 * its workers (ref-pool.ts), or the single process's own.
 */
export function localRefStore(): RefStore {
  if (!localStore) {
    const cache = refCacheFromEnv(process.env, { creds: githubCredentials(), client: githubClient() });
    const started = cache.start().catch((e: unknown) => console.error(`[ref-cache] start failed: ${e instanceof Error ? e.message : String(e)}`));
    localStore = { acquire: async (req, signal) => { await started; return cache.acquire(req, signal); } };
  }
  return localStore;
}

/** Where this process gets its ref leases: the primary's cache in a cluster worker, else its own. */
export function refStore(): RefStore {
  if (storeOverride) return storeOverride;
  return cluster.isWorker ? (workerStore ??= new WorkerRefStore()) : localRefStore();
}

/** Tests: use `store` for every ref (null: back to the environment's). */
export function setRefStore(store: RefStore | null): void {
  storeOverride = store;
}

/** The text of a failed ref call: the tool's name, then the RefError's message. */
export const refErrorText = (tool: string, e: RefError): string => `${tool}: ${e.message}`;

/** The one `Note:` line a call with `ref` carries for each repo. */
export const refNote = (ref: string, target: RefTarget): string => target.kind === 'default'
  ? `Note: ref "${ref}" is the default branch of ${target.folder}${target.commit ? `: served at the indexed commit ${target.commit}` : ''}.`
  : `Note: ref "${ref}" of ${target.folder} is commit ${target.commit}.`;

/** What a read_file or list_tree answer shows for a call with `ref`: its note, and, at a checkout, the repo's GitHub identity and the commit its links name. */
interface RefView { note: string; tree?: { id: GitHubIdentity | null; commit: string } }

export const repoProp = { type: 'string', minLength: 1, description: 'Repository: name, org/name, github.com/org/name, or an <org>__<repo> folder name' };
export const REF_DESCRIPTION = 'Branch, tag or commit (full SHA or at least 7 characters). Default: the default branch, as indexed (synced about every 2 hours). Any other ref is fetched from GitHub on first use (seconds; up to a minute for a large repo) and kept for a while.';
const refProp = { type: 'string', minLength: 1, description: REF_DESCRIPTION };

const FILE_TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file of a repo (default branch, or the ref given) with line numbers, up to 2,000 lines or 200,000 bytes per call. The header gives the language, the total lines, the range shown and, when the file continues, the next startLine (and, inside a line longer than one call returns, the startByte to continue it). Binary files are refused; a symlink reads as its target path.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        path: { type: 'string', minLength: 1, description: 'File path relative to the repo root' },
        ref: refProp,
        startLine: { type: 'integer', minimum: 1, description: 'First line to return, from 1 (default 1)' },
        endLine: { type: 'integer', minimum: 1, description: 'Last line to return (default startLine + 1999; at most 2,000 lines per call)' },
        startByte: { type: 'integer', minimum: 0, description: 'Byte offset into startLine to start from (default 0): only to continue a line longer than one call returns, with the value the header gives' },
      },
      required: ['repo', 'path'],
    },
  },
  {
    name: 'list_tree',
    description: 'List the files and directories under a path of a repo (default branch, or the ref given), breadth-first down to `depth` levels. One entry per line with its path from the repo root, directories ending in /, indented by depth, directories first. Stops at maxEntries or 200,000 characters and says it was truncated. .git is never listed.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        path: { type: 'string', description: 'Directory relative to the repo root (default: the root)' },
        ref: refProp,
        depth: { type: 'integer', minimum: 1, maximum: 10, description: 'Levels to list (default 1: the directory\'s own entries)' },
        maxEntries: { type: 'integer', minimum: 1, maximum: 10000, description: 'Entries to return at most (default 1000)' },
        includeFiles: { type: 'boolean', description: 'List files (default true)' },
        includeDirectories: { type: 'boolean', description: 'List directories (default true)' },
      },
      required: ['repo'],
    },
  },
];

export function registerFileTools() {
  return fileToolsEnabled() ? FILE_TOOLS : [];
}

const SCHEMAS = new Map(FILE_TOOLS.map((t) => [t.name, t.inputSchema as InputSchema]));

class Timeout extends Error {}
const checkDeadline = (deadline: number): void => { if (Date.now() > deadline) throw new Timeout(); };

// ---------------------------------------------------------------------------
// Clone root and repos
// ---------------------------------------------------------------------------

/** The clone root: CODE_SEARCH_SOURCES_DIR, else the directory the last index run read; null when neither exists. */
export function sourcesRoot(ctx: ServerContext): string | null {
  for (const dir of [process.env.CODE_SEARCH_SOURCES_DIR, ctx.directoryPath]) {
    if (dir && existsSync(dir)) return dir;
  }
  return null;
}

/**
 * A clone and the repo it is: host, org and name from its origin URL, else
 * from an <org>__<repo> folder name, else the folder name (org unknown).
 */
interface RepoIdentity { name: string; path: string; host: string; org: string | null; repo: string }

let repoCache: { root: string; mtimeMs: number; repos: Promise<RepoIdentity[]> } | null = null;

/** A link a sync has made for a moment, to rename it onto a clone's folder (the versioned layout): not a repo. */
const SWAP_LINK = /^\..+\.lnk-[A-Za-z0-9]+$/;

/** The repos the indexer finds under `root`, with their identities, read again whenever the folder changes. */
function indexedRepos(root: string): Promise<RepoIdentity[]> {
  const mtimeMs = statSync(root).mtimeMs;
  if (!repoCache || repoCache.root !== root || repoCache.mtimeMs !== mtimeMs) {
    repoCache = { root, mtimeMs, repos: Promise.all(discoverRepos(root).filter((r) => !SWAP_LINK.test(r.name)).map((r) => identify(r.name, r.path))) };
  }
  return repoCache.repos;
}

async function identify(name: string, path: string): Promise<RepoIdentity> {
  let url: string | undefined;
  try {
    const config = await readFile(join(path, '.git', 'config'), 'utf-8');
    url = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1];
  } catch { /* no readable config: a worktree's .git file, say */ }
  const origin = url ? parseOrigin(url) : null;
  if (origin) return { name, path, host: origin.host, org: origin.org, repo: origin.repo };
  const prefixed = /^(.+?)__(.+)$/.exec(name);
  return prefixed
    ? { name, path, host: 'github.com', org: prefixed[1], repo: prefixed[2] }
    : { name, path, host: 'github.com', org: null, repo: name };
}

/** A repo argument as lower-case segments: scheme, ".git" and outer slashes dropped. */
function repoValueParts(value: string): string[] {
  let v = value.trim().toLowerCase();
  for (const scheme of ['https://', 'http://']) if (v.startsWith(scheme)) v = v.slice(scheme.length);
  v = v.replace(/^\/+|\/+$/g, '');
  if (v.endsWith('.git')) v = v.slice(0, -4);
  return v.split('/');
}

/**
 * True when the argument names this clone, case-insensitively: its folder
 * name, its repo name, org/name or host/org/name. A clone whose org is
 * unknown (no origin URL, no <org>__ prefix) answers its bare name only.
 */
function namesRepo(r: RepoIdentity, parts: string[]): boolean {
  const lc = (s: string) => s.toLowerCase();
  if (parts.length === 1) return parts[0] !== '' && (parts[0] === lc(r.name) || parts[0] === lc(r.repo));
  if (parts.length > 3 || r.org === null) return false;
  const [host, org, repo] = parts.length === 3 ? parts : [lc(r.host), ...parts];
  if (org === '' || org === '.' || org === '..') return false;
  return host === lc(r.host) && repo === lc(r.repo) && org === lc(r.org);
}

/**
 * The clone's real directory when its folder resolves (through a symlink,
 * say) to a directory inside the clone root; else why it is refused. The
 * root's own real path is compared, so a root reached through a symlink still
 * works. The real directory is the one version a call then reads: a sync that
 * moves the folder's link to a new version does not change it.
 */
async function pinInRoot(root: string, r: Repo): Promise<{ real: string } | { refused: string }> {
  try {
    const [realRoot, realRepo] = await Promise.all([retryEinval(() => realpath(root)), retryEinval(() => realpath(r.path))]);
    if (realRepo === realRoot || realRepo.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return { real: realRepo };
  } catch { /* gone since it was listed */ }
  return { refused: `Repo folder ${r.name} does not resolve to a directory inside the clone root: refused.` };
}

/**
 * The folders, of those named, that outsideRoot refuses (resolving outside
 * the clone root, or gone): grep_code does not show their files, as read_file
 * and list_tree refuse them, also when the search named no repo.
 */
export async function foldersOutsideRoot(root: string, folders: Iterable<string>): Promise<Set<string>> {
  const names = [...new Set(folders)];
  const pins = await Promise.all(names.map((name) => pinInRoot(root, { name, path: join(root, name) })));
  return new Set(names.filter((_, i) => 'refused' in pins[i]));
}

const identityOf = (r: RepoIdentity): string => `${r.host}/${r.org ?? '?'}/${r.repo}`;

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** Up to 5 repo names close to `input`'s last segment: the same name in another org, a containing name, or a few edits away. */
function closeMatches(input: string, names: string[]): string[] {
  const want = (input.split('/').pop() ?? '').toLowerCase().slice(0, 100);
  if (!want) return [];
  return names
    .map((n) => {
      const base = n.toLowerCase().replace(/^.*__/, '');
      const score = base === want ? 0
        : base.includes(want) || (base.length >= 3 && want.includes(base)) ? 1
        : 2 + editDistance(want, base.slice(0, 100));
      return { n, score };
    })
    .filter((s) => s.score <= 2 + Math.max(2, Math.floor(want.length / 4)))
    .sort((a, b) => a.score - b.score || (a.n < b.n ? -1 : 1))
    .slice(0, 5)
    .map((s) => s.n);
}

type Repo = { name: string; path: string };

/** Why `input` names no clone: the same name under another identity, close names, or none. */
function unknownRepo(input: string, repos: RepoIdentity[]): string {
  const parts = repoValueParts(input);
  const last = parts[parts.length - 1];
  const sameName = parts.length > 1 ? repos.filter((r) => r.repo.toLowerCase() === last) : [];
  if (sameName.length > 0) {
    return `Unknown repo "${input}": ${last} is indexed as ${sameName.map((r) => `${identityOf(r)} (folder ${r.name})`).join(', ')}.`;
  }
  const close = closeMatches(input.trim().replace(/\/+$/, ''), repos.map((r) => r.name));
  return close.length > 0
    ? `Unknown repo "${input}". Close matches: ${close.join(', ')}.`
    : `Unknown repo "${input}": no indexed repo has a similar name (${repos.length} repos; list_repos lists them).`;
}

/**
 * `input` as one indexed repo (namesRepo, case-insensitive). A bare name held
 * by two orgs is ambiguous (repo_ambiguous): the
 * answer names each, to be picked by org/name or folder.
 */
export async function resolveRepo(root: string, input: string): Promise<Repo | { error: string }> {
  const repos = await indexedRepos(root);
  const parts = repoValueParts(input);
  const hits = repos.filter((r) => namesRepo(r, parts));
  if (hits.length === 1) {
    const pin = await pinInRoot(root, hits[0]);
    return 'refused' in pin ? { error: pin.refused } : { name: hits[0].name, path: pin.real };
  }
  if (hits.length > 1) {
    return { error: `Ambiguous repo "${input}": it names ${hits.map((r) => `${identityOf(r)} (folder ${r.name})`).join(' and ')}. Give org/name or the folder name.` };
  }
  return { error: unknownRepo(input, repos) };
}

/**
 * Repo arguments as clone folders, for a search: every clone each one names
 * (a bare name held by two orgs selects both). Unknown
 * names, listed with close matches: `unknown` beside the known ones, an
 * error when no name is known.
 */
export async function resolveRepoFolders(root: string, inputs: string[]): Promise<{ folders: string[]; unknown: string | null } | { error: string }> {
  const repos = await indexedRepos(root);
  const hits = new Map<string, RepoIdentity>();
  const unknown: string[] = [];
  for (const input of new Set(inputs)) {
    const named = repos.filter((r) => namesRepo(r, repoValueParts(input)));
    if (named.length === 0) unknown.push(unknownRepo(input, repos));
    for (const r of named) hits.set(r.name, r);
  }
  const unknownText = unknown.length > 0 ? unknown.slice(0, 5).join(' ') + (unknown.length > 5 ? ` (and ${unknown.length - 5} more unknown repos)` : '') : null;
  if (hits.size === 0) return { error: unknownText! };
  for (const r of hits.values()) {
    const pin = await pinInRoot(root, r);
    if ('refused' in pin) return { error: pin.refused };
  }
  return { folders: [...hits.keys()], unknown: unknownText };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

type Target =
  | { kind: 'file' | 'dir'; abs: string; rel: string }
  | { kind: 'symlink'; abs: string; rel: string; target: string }
  | { error: string };

const isDotGit = (name: string): boolean => name.toLowerCase() === '.git';

/** Tests only: runs before each directory of a call is read, to hold a call while a test swaps the clone's link. */
export const FILE_HOOKS: { beforeListing?: (abs: string) => void | Promise<void> } = {};

/** A directory's entries, read once per call. */
type Listings = Map<string, Promise<Dirent[]>>;
function listing(abs: string, cache: Listings): Promise<Dirent[]> {
  if (!cache.has(abs)) {
    const hook = FILE_HOOKS.beforeListing;
    cache.set(abs, hook ? Promise.resolve(hook(abs)).then(() => readdir(abs, { withFileTypes: true })) : readdir(abs, { withFileTypes: true }));
  }
  return cache.get(abs)!;
}

/** True when a directory below the repo root holds nothing (git keeps no empty directory) or is a submodule / nested repo (holds .git). */
async function isGitlinkLike(abs: string, cache: Listings): Promise<boolean> {
  const names = (await listing(abs, cache)).map((d) => d.name);
  return names.length === 0 || names.some(isDotGit);
}

/** True when the clone has no files: nothing but .git at its root. */
const hasNoFiles = async (repo: Repo): Promise<boolean> => (await readdir(repo.path)).every(isDotGit);

/** True unless HEAD names a branch with no commit (a repository with no commits). */
async function hasCommit(repo: Repo): Promise<boolean> {
  try {
    const head = (await readFile(join(repo.path, '.git', 'HEAD'), 'utf-8')).trim();
    if (!head.startsWith('ref: ')) return true;
    const ref = head.slice(5);
    if (existsSync(join(repo.path, '.git', ref))) return true;
    const packed = await readFile(join(repo.path, '.git', 'packed-refs'), 'utf-8').catch(() => '');
    return packed.split('\n').some((l) => l.endsWith(` ${ref}`));
  } catch {
    return true; // no readable HEAD (a worktree's .git file, say): assume it has commits
  }
}

/** A clone with commits but no files checked out: why, and when it can be read (or searched). */
export const noCheckoutText = (name: string, verb = 'read'): string =>
  `The clone of ${name} has no files checked out although the repository has commits; it can be ${verb} once a sync restores it.`;

/** Why a clone with no files has none. */
const noFilesText = async (repo: Repo): Promise<string> => (await hasCommit(repo)
  ? noCheckoutText(repo.name)
  : `${repo.name} is an empty repository (no commits).`);

/** True when the clone folder has commits but no files checked out (read_file and list_tree's test). */
export async function noCheckout(root: string, folder: string): Promise<boolean> {
  try {
    const repo = { name: folder, path: await retryEinval(() => realpath(join(root, folder))) };
    return await hasNoFiles(repo) && await hasCommit(repo);
  } catch {
    return false; // gone since it was listed
  }
}

/**
 * `input` inside `repo`, walked one segment at a time without following any
 * symlink. Refused: absolute paths, NUL, paths that leave the repo after
 * resolving `..`, anything under .git, a path through a symlink.
 */
async function resolvePath(repo: Repo, input: string): Promise<Target> {
  if (input.includes('\0')) return { error: 'The path contains a NUL character.' };
  if (posix.isAbsolute(input)) return { error: `"${input}" is an absolute path: give the path relative to the repo root (without the leading /).` };
  const rel = posix.normalize(input).replace(/\/+$/, '').replace(/^\.$/, '');
  if (rel === '..' || rel.startsWith('../')) return { error: `"${input}" leaves the repo root.` };
  const segments = rel ? rel.split('/') : [];
  if (segments.some(isDotGit)) return { error: `"${input}" is inside .git, which is never served.` };
  const tracked = segments.length > 0 ? await trackedAt(repo.path) : null;
  let abs = repo.path;
  let parent = '';
  let isDir = true;
  for (let i = 0; i < segments.length; i++) {
    const here = segments.slice(0, i + 1).join('/');
    abs = join(abs, segments[i]);
    // Untracked or ignored: not part of the repo, so as good as absent.
    if (tracked && !isTracked(tracked, here) && !tracked.submodules.has(here)) return { error: await notFound(repo, rel, parent) };
    let st;
    try {
      st = await lstat(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { error: await notFound(repo, rel, parent) };
      throw err;
    }
    if (st.isSymbolicLink()) {
      const target = await readlink(abs);
      const lexical = posix.normalize(posix.join(posix.dirname(here), target));
      if (posix.isAbsolute(target) || lexical === '..' || lexical.startsWith('../')) {
        return { error: `${repo.name}/${here} is a symlink to ${target}, outside the repo: refused.` };
      }
      if (i < segments.length - 1) {
        return { error: `${repo.name}/${here} is a symlink to ${target}; symlinks are not followed. Use the path through ${lexical || 'the repo root'} instead.` };
      }
      return { kind: 'symlink', abs, rel, target };
    }
    isDir = st.isDirectory();
    if (i < segments.length - 1 && !isDir) return { error: await notFound(repo, rel, parent) };
    if (!isDir && !st.isFile()) return { error: `${repo.name}/${rel} is not a regular file or directory.` };
    if (isDir) parent = here;
  }
  return { kind: isDir ? 'dir' : 'file', abs, rel };
}

/** True for a file git tracks or a directory that holds one. */
const isTracked = (t: Tracked, rel: string): boolean => t.files.has(rel) || t.dirs.has(rel);

/** "Not found", pointing at list_tree on the deepest directory of the path that exists. */
async function notFound(repo: Repo, rel: string, parent: string): Promise<string> {
  if (!parent && await hasNoFiles(repo)) return `Not found: ${repo.name}/${rel}. ${await noFilesText(repo)}`;
  return `Not found: ${repo.name}/${rel}. See what ${parent ? `${parent}/` : 'the repo root'} holds with list_tree (repo: "${repo.name}"${parent ? `, path: "${parent}"` : ''}).`;
}

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

interface Range {
  /** Lines in the file: a last line without \n counts; an empty file has 0. */
  total: number;
  binary: boolean;
  /** The bytes returned: line start from startByte, then whole lines, each with its \n. */
  bytes: Buffer;
  /** Last line returned (start - 1 when none). */
  last: number;
  lastByte: number;
  /** Bytes of line `start`, without its \n. */
  startLineBytes: number;
  /** Set when the call stopped inside line `last` (it alone was over maxReadBytes): the byte of it to continue from. */
  nextByte?: number;
}

/**
 * Lines start..end (1-based, inclusive) of a file, line `start` from byte
 * `startByte`, in one streaming pass that also counts its lines and checks
 * for binary content (a NUL byte after offset 0, the grep index's rule).
 * Holds at most maxReadBytes of it: whole lines when one fits, else the next
 * part of line `start`, cut on a character boundary.
 */
async function readRange(abs: string, start: number, end: number, startByte: number, deadline: number): Promise<Range> {
  // O_NOFOLLOW: a file a sync swapped for a symlink since resolvePath is not followed either.
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let full = false;
    let line = 1;
    let startLineBytes = 0;
    let offset = 0;
    let lastByte = -1;
    for (;;) {
      checkDeadline(deadline);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      if (chunk.indexOf(0, offset === 0 ? 1 : 0) >= 0) return { total: 0, binary: true, bytes: Buffer.alloc(0), last: start - 1, lastByte, startLineBytes: 0 };
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf(10, pos);
        const segEnd = nl === -1 ? chunk.length : nl + 1;
        let from = pos;
        if (line === start) {
          // Skip what is left of the first startByte bytes of the line (never its \n).
          from = Math.min(nl === -1 ? segEnd : nl, pos + Math.max(0, startByte - startLineBytes));
          startLineBytes += (nl === -1 ? segEnd : nl) - pos;
        }
        if (line >= start && line <= end && !full) {
          const room = FILE_LIMITS.maxReadBytes - keptBytes;
          const seg = chunk.subarray(from, segEnd);
          if (seg.length > room) full = true;
          const take = seg.subarray(0, Math.min(seg.length, room));
          if (take.length > 0) { kept.push(Buffer.from(take)); keptBytes += take.length; }
        }
        if (nl === -1) break;
        line++;
        pos = segEnd;
      }
      offset += bytesRead;
      lastByte = chunk[bytesRead - 1];
    }
    const total = offset === 0 ? 0 : lastByte === 10 ? line - 1 : line;
    let bytes = Buffer.concat(kept);
    if (!full) return { total, binary: false, bytes, last: Math.min(end, total), lastByte, startLineBytes };
    const lastNl = bytes.lastIndexOf(10);
    if (lastNl >= 0) {
      bytes = bytes.subarray(0, lastNl + 1);
      let lines = 0;
      for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) lines++;
      return { total, binary: false, bytes, last: start + lines - 1, lastByte, startLineBytes };
    }
    // Line `start` alone is over the cap: its next maxReadBytes, less a character
    // cut in half (unless that would leave nothing: the cap is below 4 bytes).
    const cut = utf8Boundary(bytes) || bytes.length;
    // All of the line's text fit, only its \n did not: the line is complete.
    const nextByte = startByte + cut < startLineBytes ? startByte + cut : undefined;
    return { total, binary: false, bytes: bytes.subarray(0, cut), last: start, lastByte, startLineBytes, ...(nextByte === undefined ? {} : { nextByte }) };
  } finally {
    await fh.close();
  }
}

/** Length of `b` without a UTF-8 character its end cuts in half. */
function utf8Boundary(b: Buffer): number {
  let lead = b.length - 1;
  while (lead > 0 && lead > b.length - 4 && (b[lead] & 0xc0) === 0x80) lead--;
  const v = b[lead];
  const len = v >= 0xf0 ? 4 : v >= 0xe0 ? 3 : v >= 0xc0 ? 2 : 1;
  return lead + len > b.length ? lead : b.length;
}

/**
 * Lines of a file of a clone under read_file's path rules (tracked files only,
 * no symlink followed, .git never served): get_line_history's check of the
 * commit read_file serves.
 */
export async function cloneFileLines(repo: Repo, input: string): Promise<{ lines: number; rel: string } | { error: string }> {
  const target = await resolvePath(repo, input);
  if ('error' in target) return target;
  if (target.kind === 'dir') return { error: `${repo.name}/${target.rel} is a directory.` };
  if (target.kind === 'symlink') return { error: `${repo.name}/${target.rel} is a symlink to ${target.target}; give the path of a file.` };
  const r = await readRange(target.abs, 1, 1, 0, Date.now() + FILE_LIMITS.timeoutMs);
  if (r.binary) return { error: `${repo.name}/${target.rel} is a binary file.` };
  return { lines: r.total, rel: target.rel };
}

const LFS_POINTER = 'version https://git-lfs.github.com/spec/v1\n';
export const n = (v: number): string => v.toLocaleString('en-US');

/** The clone's GitHub identity, null when it is not a clone of a GitHub repo. */
const identityOfClone = (repo: Repo) => repoIdentityAt(repo.path, repo.name);

/** The `Commit:` header line: the commit a read serves (a checkout's own, else the clone's HEAD) and its committer date; null when no commit is known. */
async function commitLine(repo: Repo, commit: string | undefined): Promise<string | null> {
  const sha = commit ?? await headFromFiles(repo.path);
  if (!sha) return null;
  const date = await commitDateAt(repo.path, sha);
  return `Commit: ${sha}${date ? ` · ${date}` : ''}`;
}

async function readFileTool(args: Record<string, unknown>, repo: Repo, deadline: number, at?: RefView): Promise<ToolResult> {
  const target = await resolvePath(repo, args.path as string);
  if ('error' in target) return toolError(`read_file: ${target.error}`);
  const where = `${repo.name}/${target.rel}`;
  if (target.kind === 'dir') {
    return toolError(`read_file: ${where} is a directory. See what it holds with list_tree (repo: "${repo.name}", path: "${target.rel}").`);
  }
  const start = (args.startLine as number | undefined) ?? 1;
  const startByte = (args.startByte as number | undefined) ?? 0;
  const requestedEnd = (args.endLine as number | undefined) ?? start + FILE_LIMITS.maxLines - 1;
  if (requestedEnd < start) return toolError(`read_file: endLine ${requestedEnd} is before startLine ${start}.`);
  const capped = requestedEnd - start + 1 > FILE_LIMITS.maxLines;
  const end = capped ? start + FILE_LIMITS.maxLines - 1 : requestedEnd;

  if (target.kind === 'symlink') {
    // What git stores for a symlink: its target path, one line, no newline.
    if (start > 1) return toolError(`read_file: startLine ${start} is past the end of ${where}, which has 1 line.`);
    if (startByte > 0) return toolError(`read_file: startByte ${startByte} is past the end of line 1 of ${where}, which has ${n(Buffer.byteLength(target.target))} bytes.`);
    const id = at?.tree ? at.tree.id : await identityOfClone(repo);
    const commitRow = await commitLine(repo, at?.tree?.commit);
    return toolText([
      `# ${where}`,
      'Language: symlink · 1 lines · showing lines 1-1',
      ...(commitRow ? [commitRow] : []),
      ...(id ? [`Link: ${permalink(id, target.rel, undefined, undefined, at?.tree?.commit)}`] : []),
      ...(at ? [at.note] : []),
      `Note: a symlink to ${target.target}; symlinks are not followed: read that path (from the symlink's directory) for its content.`,
      'Note: no newline at end of file.',
      '',
      `1\t${target.target}`,
    ].join('\n'));
  }

  const r = await readRange(target.abs, start, end, startByte, deadline);
  if (r.binary) {
    const size = (await lstat(target.abs)).size;
    return toolError(`read_file: ${where} is a binary file (${n(size)} bytes); read_file returns text only.`);
  }
  const language = langFromExt(extname(target.rel).toLowerCase());
  const id = at?.tree ? at.tree.id : await identityOfClone(repo);
  const commit = at?.tree?.commit;
  const commitRow = await commitLine(repo, commit);
  if (r.total === 0 && start === 1 && startByte === 0) {
    return toolText(`# ${where}\nLanguage: ${language} · 0 lines (empty file)${commitRow ? `\n${commitRow}` : ''}${id ? `\nLink: ${permalink(id, target.rel, undefined, undefined, commit)}` : ''}${at ? `\n${at.note}` : ''}`);
  }
  if (start > r.total) return toolError(`read_file: startLine ${start} is past the end of ${where}, which has ${n(r.total)} lines.`);
  if (startByte > 0 && startByte >= r.startLineBytes) {
    return toolError(`read_file: startByte ${n(startByte)} is past the end of line ${start} of ${where}, which has ${n(r.startLineBytes)} bytes.`);
  }

  const more = r.nextByte !== undefined || r.last < r.total;
  const next = r.nextByte !== undefined ? ` · next: startLine ${r.last}, startByte ${r.nextByte}` : more ? ` · next startLine: ${r.last + 1}` : '';
  const notes: string[] = at ? [at.note] : [];
  if (startByte > 0) notes.push(`Note: line ${start} shown from byte ${n(startByte)}.`);
  if (r.nextByte !== undefined) {
    notes.push(`Note: line ${start} is ${n(r.startLineBytes)} bytes, over the ${n(FILE_LIMITS.maxReadBytes)} bytes one call returns: showing bytes ${n(startByte)}-${n(r.nextByte)} of it; continue with startLine ${start}, startByte ${r.nextByte}.`);
  } else if (more && r.last < end) notes.push(`Note: stopped at ${n(FILE_LIMITS.maxReadBytes)} bytes per call.`);
  if (capped) notes.push(`Note: at most ${n(FILE_LIMITS.maxLines)} lines per call.`);
  if (!more && r.lastByte !== 10) notes.push('Note: no newline at end of file.');
  if (!isUtf8(r.bytes)) notes.push('Note: not valid UTF-8; invalid bytes are shown as U+FFFD.');
  if (start === 1 && startByte === 0 && r.bytes.subarray(0, LFS_POINTER.length).toString('latin1') === LFS_POINTER) {
    notes.push('Note: a Git LFS pointer; the file\'s content is stored in Git LFS, not in the repo.');
  }

  const text = r.bytes.toString('utf-8');
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  const header = [
    `# ${where}`,
    `Language: ${language} · ${n(r.total)} lines · showing lines ${start}-${r.last}${next}`,
    ...(commitRow ? [commitRow] : []),
    ...(id ? [`Link: ${permalink(id, target.rel, start, startByte > 0 ? undefined : r.last, commit)}`] : []),
    ...notes,
  ];
  return toolText(`${header.join('\n')}\n\n${lines.map((l, i) => `${start + i}\t${l}`).join('\n')}`);
}

// ---------------------------------------------------------------------------
// list_tree
// ---------------------------------------------------------------------------

interface Entry { rel: string; dir: boolean; depth: number }

const collator = new Intl.Collator('en', { sensitivity: 'base' });
/** Directories first, then by name at base strength (case and accents ignored), then by code units. */
const childOrder = (a: { name: string; dir: boolean }, b: { name: string; dir: boolean }): number =>
  (a.dir === b.dir ? 0 : a.dir ? -1 : 1) || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The entries of one directory as git has them: no .git, no empty directory or submodule, nothing untracked or ignored (when `tracked` is known); a symlink is a file. */
async function children(abs: string, rel: string, tracked: Tracked | null, cache: Listings): Promise<Array<{ name: string; dir: boolean }>> {
  const kids: Array<{ name: string; dir: boolean }> = [];
  for (const d of await listing(abs, cache)) {
    if (isDotGit(d.name)) continue;
    if (tracked && !isTracked(tracked, rel ? `${rel}/${d.name}` : d.name)) continue;
    if (d.isDirectory()) {
      if (!(await isGitlinkLike(join(abs, d.name), cache))) kids.push({ name: d.name, dir: true });
    } else if (d.isFile() || d.isSymbolicLink()) {
      kids.push({ name: d.name, dir: false });
    }
  }
  return kids.sort(childOrder);
}

/** An entry's output line, as list_tree prints it. */
const entryLine = (e: Entry): string => `${'  '.repeat(e.depth - 1)}${e.rel}${e.dir ? '/' : ''}`;

/**
 * Breadth-first from `rel`: each directory's children in childOrder, a
 * directory queued while its depth is below `depth`, entries added until
 * maxEntries or until their lines would pass maxTreeChars (then truncated,
 * saying which).
 */
async function walkTree(
  repoPath: string, rel: string,
  opts: { depth: number; maxEntries: number; includeFiles: boolean; includeDirectories: boolean },
  deadline: number,
): Promise<{ entries: Entry[]; truncated: false | 'entries' | 'size' }> {
  const entries: Entry[] = [];
  if (!opts.includeFiles && !opts.includeDirectories) return { entries, truncated: false };
  const cache: Listings = new Map();
  const tracked = await trackedAt(repoPath);
  const queue = [{ rel, depth: 0 }];
  let chars = 0;
  while (queue.length > 0) {
    checkDeadline(deadline);
    const dir = queue.shift()!;
    for (const kid of await children(join(repoPath, dir.rel), dir.rel, tracked, cache)) {
      const kidRel = dir.rel ? `${dir.rel}/${kid.name}` : kid.name;
      if (kid.dir && dir.depth + 1 < opts.depth) queue.push({ rel: kidRel, depth: dir.depth + 1 });
      if (kid.dir ? !opts.includeDirectories : !opts.includeFiles) continue;
      if (entries.length >= opts.maxEntries) return { entries, truncated: 'entries' };
      const entry = { rel: kidRel, dir: kid.dir, depth: dir.depth + 1 };
      chars += entryLine(entry).length + 1;
      if (chars > FILE_LIMITS.maxTreeChars) return { entries, truncated: 'size' };
      entries.push(entry);
    }
  }
  return { entries, truncated: false };
}

/** Tree order for display: each directory right before what it holds. */
function treeOrder(a: Entry, b: Entry): number {
  const pa = a.rel.split('/');
  const pb = b.rel.split('/');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    return childOrder({ name: pa[i], dir: i < pa.length - 1 || a.dir }, { name: pb[i], dir: i < pb.length - 1 || b.dir });
  }
  return pa.length - pb.length;
}

async function listTreeTool(args: Record<string, unknown>, repo: Repo, deadline: number, at?: RefView): Promise<ToolResult> {
  const target = await resolvePath(repo, (args.path as string | undefined) ?? '');
  if ('error' in target) return toolError(`list_tree: ${target.error}`);
  const where = target.rel ? `${repo.name}/${target.rel}` : repo.name;
  if (target.kind === 'file') return toolError(`list_tree: ${where} is a file. Read it with read_file (repo: "${repo.name}", path: "${target.rel}").`);
  if (target.kind === 'symlink') return toolError(`list_tree: ${where} is a symlink to ${target.target}, not a directory; symlinks are not followed.`);
  if (!target.rel && await hasNoFiles(repo)) {
    return await hasCommit(repo) ? toolError(`list_tree: ${await noFilesText(repo)}`) : toolText(`# ${where}\n0 entries · ${await noFilesText(repo)}${at ? `\n${at.note}` : ''}`);
  }
  if (target.rel && await isGitlinkLike(target.abs, new Map())) {
    return toolError(`list_tree: ${where} is a submodule or an empty directory: its files are not part of ${repo.name}.`);
  }

  const depth = (args.depth as number | undefined) ?? 1;
  const maxEntries = (args.maxEntries as number | undefined) ?? 1000;
  const { entries, truncated } = await walkTree(repo.path, target.rel, {
    depth,
    maxEntries,
    includeFiles: (args.includeFiles as boolean | undefined) ?? true,
    includeDirectories: (args.includeDirectories as boolean | undefined) ?? true,
  }, deadline);
  const lines = entries.sort(treeOrder).map(entryLine);
  const id = at?.tree ? at.tree.id : await identityOfClone(repo);
  const commit = at?.tree?.commit;
  const header = [
    `# ${where}`,
    `${n(entries.length)} entries · depth ${depth} · truncated: ${truncated === 'entries' ? `yes, stopped at maxEntries ${n(maxEntries)}`
      : truncated === 'size' ? `yes, stopped at ${n(FILE_LIMITS.maxTreeChars)} characters of entries` : 'no'}`,
    ...(id && (commit || id.commit) ? [`Link: ${treeLink(id, target.rel, commit)}`] : []),
    ...(at ? [at.note] : []),
    ...(truncated === 'entries' ? ['Note: raise maxEntries (up to 10,000), lower depth, or list a subdirectory for the rest.']
      : truncated === 'size' ? ['Note: lower depth, or list a subdirectory for the rest.'] : []),
  ];
  return toolText(lines.length > 0 ? `${header.join('\n')}\n\n${lines.join('\n')}` : header.join('\n'));
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** The "sources not available yet" answer: no clone root known. */
export const noSources = (tool: string): ToolResult =>
  toolError(`${tool}: sources not available yet. The repo clones are known once the first index run has finished; try again in a few minutes.`);

// One gate per process, like the greps' (each call holds at most a read's
// bytes or a walk's listings); rebuilt when a test changes the limits.
let fileGate = new ConcurrencyGate(FILE_LIMITS.concurrency, FILE_LIMITS.queue);
function gate(): ConcurrencyGate {
  if (fileGate.limit !== FILE_LIMITS.concurrency || fileGate.queue !== FILE_LIMITS.queue) {
    fileGate = new ConcurrencyGate(FILE_LIMITS.concurrency, FILE_LIMITS.queue);
  }
  return fileGate;
}

export async function handleFileTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (!fileToolsEnabled()) return null;
  const schema = SCHEMAS.get(name);
  if (!schema) return null;
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);
  const ref = args.ref === undefined || args.ref === null ? undefined : (args.ref as string);

  const started = Date.now();
  let deadline = started + FILE_LIMITS.timeoutMs;
  let lease: RefLease | null = null;
  let result: ToolResult;
  try {
    const root = sourcesRoot(ctx);
    if (!root) {
      result = noSources(name);
    } else {
      // With a ref, the lease comes first and the call's time limit and slot only after it: a slow fetch holds neither.
      let at: RefView | undefined;
      let found: Repo | undefined;
      let refused: ToolResult | undefined;
      if (ref !== undefined) {
        const r = await resolveRepo(root, args.repo as string);
        if ('error' in r) {
          refused = toolError(`${name}: ${r.error}`);
        } else {
          found = r;
          lease = await refStore().acquire({ root, folder: r.name, ref, index: false }, signal);
          deadline = Date.now() + FILE_LIMITS.timeoutMs;
          const t = lease.target;
          at = { note: refNote(ref, t), ...(t.kind === 'tree' ? { tree: { id: await repoIdentity(root, r.name), commit: t.commit } } : {}) };
          if (t.kind === 'tree') found = { name: r.name, path: t.dir };
        }
      }
      if (refused) {
        result = refused;
      } else {
        // Waiting for a slot counts against the call's time limit; a caller that went away leaves the queue.
        const wait = AbortSignal.any([AbortSignal.timeout(Math.max(0, deadline - Date.now())), ...(signal ? [signal] : [])]);
        result = await gate().run(async () => {
          const repo = found ?? await resolveRepo(root, args.repo as string);
          if ('error' in repo) return toolError(`${name}: ${repo.error}`);
          return (name === 'read_file' ? readFileTool : listTreeTool)(args, repo, deadline, at);
        }, wait);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (err instanceof RefError) {
      result = toolError(refErrorText(name, err));
    } else if (err instanceof BusyError) {
      result = toolError(`${name}: busy: ${err.limit} file-tool calls are running in this process and ${err.queue} are waiting. Retry shortly.`);
    } else if (err instanceof GrepError && signal?.aborted) {
      result = toolError(`${name}: cancelled by the client.`);
    } else if (err instanceof Timeout || err instanceof GrepError) {
      // GrepError here: the wait for a slot reached the time limit.
      result = toolError(`${name}: stopped after ${FILE_LIMITS.timeoutMs / 1000} s without finishing; narrow the request.`);
    } else {
      result = toolError(`${name} failed${code ? ` (${code})` : `: ${err instanceof Error ? err.message : String(err)}`}.`);
    }
  } finally {
    lease?.release();
  }
  const outcome = result.isError ? 'error' : 'ok';
  if (result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
