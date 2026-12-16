/**
 * Who a clone is on GitHub, and where its files live there. Plain fs reads
 * only: no git process, and it works on a read-only mount. The raw origin URL
 * (which may carry credentials) is parsed and dropped; nothing here keeps or
 * returns it.
 */

import { readFile, realpath, stat } from 'node:fs/promises';
import { retryEinval } from './fs-retry.js';
import { extname, join } from 'node:path';

export interface RepoIdentity {
  /** Folder name under the clone root = the repo's name in every tool. */
  folder: string;
  /** GitHub owner as written in the origin URL (case kept). */
  org: string;
  /** GitHub repo name from the origin URL, ".git" and trailing "/" dropped. */
  repo: string;
  /** HEAD commit, 40 (or 64) lower-case hex; '' when HEAD has no commit (empty repo). */
  commit: string;
  /** <name> when .git/HEAD is "ref: refs/heads/<name>"; absent when detached. */
  defaultBranch?: string;
}

/** https://[user@]host/org/repo[.git], ssh://..., git@host:org/repo[.git] */
export function parseOrigin(url: string): { host: string; org: string; repo: string } | null {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)[/:]([^/]+)\/([^/]+?)(?:\.git)?\/*$/i.exec(url);
  return m ? { host: m[1], org: m[2], repo: m[3] } : null;
}

const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

async function readText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf-8'); } catch { return null; }
}

async function stampOf(path: string): Promise<string> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.mtimeNs}:${s.size}:${s.ino}`;
  } catch { return 'none'; }
}

/** The loose ref file of a branch, or null when the name could leave refs/heads. */
function looseRefPath(gitDir: string, branch: string): string | null {
  return branch.split('/').includes('..') ? null : join(gitDir, 'refs', 'heads', branch);
}

/** Keyed by the clone's real directory: a swapped clone (a new version directory) is a new key. Capped, oldest dropped, so retired versions do not pile up. */
const cache = new Map<string, { stamp: string; value: RepoIdentity }>();
const CACHE_MAX = 10_000;

async function stampFor(gitDir: string, branch: string | undefined): Promise<string> {
  const loose = branch !== undefined ? looseRefPath(gitDir, branch) : null;
  return (await Promise.all([
    stampOf(join(gitDir, 'HEAD')),
    stampOf(join(gitDir, 'config')),
    stampOf(join(gitDir, 'packed-refs')),
    loose ? stampOf(loose) : 'none',
  ])).join('|');
}

async function read(folder: string, gitDir: string): Promise<RepoIdentity | null> {
  const config = await readText(join(gitDir, 'config'));
  const url = config ? /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1] : undefined;
  const origin = url ? parseOrigin(url) : null;
  if (!origin || origin.host.toLowerCase() !== 'github.com') return null;

  const head = (await readText(join(gitDir, 'HEAD')))?.trim();
  if (head === undefined) return null;
  const id: RepoIdentity = { folder, org: origin.org, repo: origin.repo, commit: '' };
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) {
    const branch = ref[1];
    id.defaultBranch = branch;
    const loose = looseRefPath(gitDir, branch);
    const looseSha = loose ? (await readText(loose))?.trim() : undefined;
    if (looseSha && HEX.test(looseSha)) id.commit = looseSha.toLowerCase();
    else {
      const packed = (await readText(join(gitDir, 'packed-refs'))) ?? '';
      for (const line of packed.split('\n')) {
        const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/i.exec(line.trim());
        if (m && m[2] === `refs/heads/${branch}`) { id.commit = m[1].toLowerCase(); break; }
      }
    }
  } else if (HEX.test(head)) id.commit = head.toLowerCase();
  return id;
}

/**
 * The identity of the clone at `dir`, a real directory (no symlink to follow):
 * every read of one call comes from that one version. `folder` is the name
 * the clone has under the clone root.
 */
export async function repoIdentityAt(dir: string, folder: string): Promise<RepoIdentity | null> {
  const gitDir = join(dir, '.git');
  const hit = cache.get(dir);
  if (hit) {
    const stamp = await stampFor(gitDir, hit.value.defaultBranch);
    if (stamp === hit.stamp) return hit.value;
  }
  try {
    if (!(await stat(gitDir)).isDirectory()) { cache.delete(dir); return null; }
  } catch { cache.delete(dir); return null; }
  // The stamp is taken before the read, so a change during the read shows on the next call.
  const first = await stampFor(gitDir, hit?.value.defaultBranch);
  const value = await read(folder, gitDir);
  if (!value) { cache.delete(dir); return null; }
  // A moved branch changes which loose ref file is watched: stamp again for the one just read.
  const stamp = value.defaultBranch === hit?.value.defaultBranch ? first : await stampFor(gitDir, value.defaultBranch);
  cache.set(dir, { stamp, value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return value;
}

/**
 * The clone's GitHub identity and HEAD, or null when it is not a clone of a
 * GitHub repo. The folder is resolved once (it may be a symlink that a sync
 * moves to a new version), and every read comes from that real directory.
 */
export async function repoIdentity(root: string, folder: string): Promise<RepoIdentity | null> {
  const link = join(root, folder);
  return repoIdentityAt(await retryEinval(() => realpath(link)).catch(() => link), folder);
}

const enc = (s: string): string =>
  encodeURIComponent(s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�'));
const encPath = (p: string): string => p.split('/').map(enc).join('/');

/** Extensions GitHub renders: a line anchor does nothing on them without ?plain=1. */
const RENDERED = new Set([
  '.md', '.markdown', '.mdown', '.mkdn', '.mkd', '.mdwn', '.mdtxt', '.mdtext', '.rmd', '.rst', '.adoc', '.asciidoc',
  '.asc', '.org', '.textile', '.rdoc', '.creole', '.mediawiki', '.wiki', '.pod', '.ipynb', '.csv', '.tsv', '.svg',
  '.geojson', '.topojson',
]);

const ref = (id: RepoIdentity, commit?: string): string => commit || id.commit || id.defaultBranch || 'HEAD';

export function repoLink(id: RepoIdentity): string {
  return `https://github.com/${enc(id.org)}/${enc(id.repo)}`;
}

export function permalink(id: RepoIdentity, path: string, startLine?: number, endLine?: number, commit?: string): string {
  let url = `${repoLink(id)}/blob/${ref(id, commit)}/${encPath(path)}`;
  if (startLine === undefined || !Number.isInteger(startLine) || startLine < 1) return url;
  if (RENDERED.has(extname(path).toLowerCase())) url += '?plain=1';
  return `${url}#L${startLine}${endLine !== undefined && Number.isInteger(endLine) && endLine > startLine ? `-L${endLine}` : ''}`;
}

export function treeLink(id: RepoIdentity, path: string, commit?: string): string {
  return `${repoLink(id)}/tree/${ref(id, commit)}${path ? `/${encPath(path)}` : ''}`;
}

/** Tests only. */
export function clearRepoIdentityCache(): void {
  cache.clear();
}
