/**
 * Test helper for the ref cache: bare "GitHub" origins on disk
 * (<tmp>/origins/acme/<repo>.git, fetched through GITHUB_SERVER_URL=file://<tmp>/origins),
 * depth-1-style clones under a clone root whose origin URL is the github.com
 * one (so repoIdentity reads them), and a fake GitHubClient that resolves refs
 * against the bare origins the way GitHub's `commits/{ref}` does.
 *
 * History of a fixture repo (content is synthetic):
 *   main:          M1 (a.txt "one", src/main.go)  ->  M2 (a.txt "two", default-only.txt)
 *   feature/a/b:   M1 -> F1 (branch-only.txt, newdir/x.txt)
 *   same:          M1 -> M2 -> S1 (empty commit: the tree of main, another commit)
 *   v1: lightweight tag on M1;  v2: annotated tag on F1
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitHubError } from '../github/client.js';
import type { GitHubCredentials } from '../github/credentials.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { git } from './_zoekt.js';

export const ORG = 'acme';

export interface RefFixture {
  tmp: string;
  /** GITHUB_SERVER_URL for tests: file://<tmp>/origins */
  serverUrl: string;
  /** Clone root. */
  root: string;
  /** Repo name -> its commits. */
  repos: Map<string, { m1: string; m2: string; f1: string; same: string; bare: string; work: string; clone: string }>;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

/** One origin plus its clone (checked out at main = M2, origin URL https://github.com/acme/<repo>.git). */
export function addRepo(fx: RefFixture, repo: string, extra: Record<string, string> = {}): void {
  const work = join(fx.tmp, 'work', repo);
  const bare = join(fx.tmp, 'origins', ORG, `${repo}.git`);
  mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'core.autocrlf', 'false');
  write(work, { 'a.txt': 'one\n', 'src/main.go': 'package main\n', ...extra });
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'M1');
  const m1 = git(work, 'rev-parse', 'HEAD').trim();
  git(work, 'tag', 'v1');
  git(work, 'checkout', '-q', '-b', 'feature/a/b');
  write(work, { 'branch-only.txt': 'BRANCH_ONLY_TEXT\n', 'newdir/x.txt': 'x\n' });
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'F1');
  const f1 = git(work, 'rev-parse', 'HEAD').trim();
  git(work, 'tag', '-a', 'v2', '-m', 'annotated');
  git(work, 'checkout', '-q', 'main');
  write(work, { 'a.txt': 'two\n', 'default-only.txt': 'DEFAULT_ONLY_TEXT\n' });
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'M2');
  const m2 = git(work, 'rev-parse', 'HEAD').trim();
  git(work, 'checkout', '-q', '-b', 'same');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'S1');
  const same = git(work, 'rev-parse', 'HEAD').trim();
  git(work, 'checkout', '-q', 'main');
  mkdirSync(dirname(bare), { recursive: true });
  git(work, 'clone', '-q', '--bare', work, bare);
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const clone = join(fx.root, repo);
  git(fx.tmp, 'clone', '-q', bare, clone);
  git(clone, 'remote', 'set-url', 'origin', `https://github.com/${ORG}/${repo}.git`);
  fx.repos.set(repo, { m1, m2, f1, same, bare, work, clone });
  clearRepoIdentityCache();
}

export function makeRefFixture(tmp: string, repos: string[] = ['alpha']): RefFixture {
  const fx: RefFixture = { tmp, serverUrl: `file://${join(tmp, 'origins')}`, root: join(tmp, 'root'), repos: new Map() };
  mkdirSync(fx.root, { recursive: true });
  for (const r of repos) addRepo(fx, r);
  return fx;
}

/** Pushes a new commit to a branch of the bare origin (like a push to GitHub); force: the branch is rewritten. Returns the new SHA. */
export function pushCommit(fx: RefFixture, repo: string, branch: string, file: string, content: string, force = false): string {
  const r = fx.repos.get(repo)!;
  git(r.work, 'checkout', '-q', branch);
  if (force) git(r.work, 'reset', '-q', '--hard', 'HEAD~1');
  write(r.work, { [file]: content });
  git(r.work, 'add', '-A');
  git(r.work, 'commit', '-q', '-m', `edit ${file}`);
  git(r.work, 'push', '-q', ...(force ? ['--force'] : []), r.bare, branch);
  git(r.work, 'checkout', '-q', 'main');
  return git(r.work, 'rev-parse', branch).trim();
}

export function deleteBranch(fx: RefFixture, repo: string, branch: string): void {
  git(fx.repos.get(repo)!.work, 'push', '-q', fx.repos.get(repo)!.bare, `:${branch}`);
}

/** The commit SHAs of main's history plus n empty commits on a throwaway branch: n distinct full SHAs that exist on the origin. */
export function manyShas(fx: RefFixture, repo: string, n: number): string[] {
  const r = fx.repos.get(repo)!;
  git(r.work, 'checkout', '-q', '-b', `many-${n}`, 'main');
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    git(r.work, 'commit', '-q', '--allow-empty', '-m', `many ${i}`);
    out.push(git(r.work, 'rev-parse', 'HEAD').trim());
  }
  git(r.work, 'push', '-q', r.bare, `many-${n}`);
  git(r.work, 'checkout', '-q', 'main');
  return out;
}

/** A GitHubClient stand-in: resolves against the bare origins like GET commits/{ref}, and counts its calls. */
export class FakeGitHub {
  calls: Array<{ org: string; repo: string; ref: string }> = [];
  constructor(private readonly fx: RefFixture) {}
  async resolveRef(org: string, repo: string, ref: string): Promise<string> {
    this.calls.push({ org, repo, ref });
    const r = this.fx.repos.get(repo);
    if (!r || org !== ORG) throw new GitHubError('not_found', 'Not Found', org, repo);
    try {
      return git(r.bare, 'rev-parse', '--verify', '-q', `${ref}^{commit}`).trim();
    } catch {
      throw new GitHubError('unknown_ref', `No commit found for SHA: ${ref}`, org, repo);
    }
  }
}

export function fakeCreds(mode: 'none' | 'token', token = 'ghp_FAKE0123456789abcdefghijklmnopqrstuv'): GitHubCredentials & { invalidated: string[] } {
  const invalidated: string[] = [];
  return {
    mode,
    invalidated,
    tokenFor: async () => (mode === 'token' ? { token, fallback: false } : null),
    invalidate: (org: string) => { invalidated.push(org); },
  };
}

/** Digest of every entry of a directory (path, size, mode, mtime; .git included), symlinks not followed. */
export function treeDigest(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const s = lstatSync(p);
      h.update(`${p}\0${s.size}\0${s.mode}\0${s.mtimeMs}\n`);
      if (s.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return h.digest('hex');
}
