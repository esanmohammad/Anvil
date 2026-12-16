/**
 * Test helper for versioned clones and the merge poller: bare "GitHub" origins
 * at <tmp>/origins/<org>/<repo>.git (fetched through file://), a work tree per
 * origin to commit and push from, depth-1 clones under a clone root whose
 * origin URL is the github.com one, and a digest of a tree (inode, size, mode,
 * mtime, SHA-256) to prove a version is never modified.
 */

import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './_zoekt.js';

export interface Origin { org: string; repo: string; bare: string; work: string }

export const serverUrlOf = (tmp: string): string => `file://${join(tmp, 'origins')}`;

export function write(dir: string, files: Record<string, string | null>): void {
  for (const [p, c] of Object.entries(files)) {
    const f = join(dir, p);
    if (c === null) { rmSync(f, { force: true }); continue; }
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, c);
  }
}

export function head(dir: string): string {
  return git(dir, 'rev-parse', 'HEAD').trim();
}

/** An origin with one commit on `branch`. */
export function makeOrigin(tmp: string, org: string, repo: string, files: Record<string, string> = { 'a.txt': 'one\n', 'src/m.go': 'package m\n' }, branch = 'main'): Origin {
  const work = join(tmp, 'work', org, repo);
  const bare = join(tmp, 'origins', org, `${repo}.git`);
  mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', branch);
  write(work, files);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'first');
  mkdirSync(dirname(bare), { recursive: true });
  git(tmp, 'init', '-q', '--bare', '-b', branch, bare);
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-q', 'origin', branch);
  return { org, repo, bare, work };
}

/** Commit `files` (null deletes) on the work tree's current branch and push it; returns the commit. */
export function commitPush(o: Origin, files: Record<string, string | null>, opts: { message?: string; force?: boolean; chmod?: string[] } = {}): string {
  write(o.work, files);
  for (const p of opts.chmod ?? []) chmodSync(join(o.work, p), 0o755);
  git(o.work, 'add', '-A');
  git(o.work, 'commit', '-q', '--allow-empty', '-m', opts.message ?? 'change');
  const branch = git(o.work, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  git(o.work, 'push', '-q', ...(opts.force ? ['--force'] : []), 'origin', `HEAD:${branch}`);
  return head(o.work);
}

/** A depth-1 clone of `o` at <root>/<folder> with origin https://github.com/<org>/<repo>.git. */
export function cloneInto(root: string, folder: string, o: Origin): string {
  const dir = join(root, folder);
  mkdirSync(root, { recursive: true });
  git(root, 'clone', '-q', '--depth=1', `file://${o.bare}`, dir);
  git(dir, 'remote', 'set-url', 'origin', `https://github.com/${o.org}/${o.repo}.git`);
  return dir;
}

/** Every entry under `dir` (symlinks not followed): path -> inode, size, mode, mtime and content hash (or link target). */
export function digest(dir: string, opts: { skipTop?: string[] } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    const abs = join(dir, rel);
    for (const name of readdirSync(abs).sort()) {
      if (rel === '' && opts.skipTop?.includes(name)) continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, r), { bigint: true });
      if (st.isSymbolicLink()) out.set(r, `l ${readlinkSync(join(dir, r))}`);
      else if (st.isDirectory()) { out.set(r, `d ${st.mode}`); walk(r); } else {
        const sha = createHash('sha256').update(readFileSync(join(dir, r))).digest('hex');
        out.set(r, `f ${st.ino} ${st.size} ${st.mode} ${st.mtimeNs} ${sha}`);
      }
    }
  };
  walk('');
  return out;
}

export function diffDigest(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of a) if (b.get(k) !== v) out.push(`${k}: ${v} != ${b.get(k)}`);
  for (const k of b.keys()) if (!a.has(k)) out.push(`${k}: added`);
  return out;
}
