/**
 * repo-identity: origin parsing, HEAD resolution with its cache, GitHub links,
 * and the indexed-commit helper.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStorage } from '@esankhan3/anvil-knowledge-core';

import {
  parseOrigin, repoIdentity, permalink, treeLink, repoLink, clearRepoIdentityCache, type RepoIdentity,
} from '../repo-identity.js';
import { indexedCommits } from '../tools/indexed-commit.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf-8' }).trim();

let root = '';
before(() => { root = mkdtempSync(join(tmpdir(), 'cs-repo-id-')); });
after(() => { rmSync(root, { recursive: true, force: true }); });
beforeEach(() => clearRepoIdentityCache());

function clone(folder: string, origin: string | null, commit = true): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  if (commit) { writeFileSync(join(dir, 'a.txt'), 'x'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'one'); }
  return dir;
}

describe('parseOrigin', () => {
  const want = { host: 'github.com', org: 'o', repo: 'r' };
  for (const url of [
    'https://github.com/o/r', 'https://github.com/o/r.git', 'https://github.com/o/r/', 'https://github.com/o/r.git/',
    'https://x-access-token:tok@github.com/o/r.git', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r', 'ssh://git@github.com/o/r.git',
  ]) it(`parses ${url.replace(/:tok@/, ':***@')}`, () => assert.deepEqual(parseOrigin(url), want));
  it('keeps other hosts and the case of org and repo', () => {
    assert.deepEqual(parseOrigin('https://gitlab.example.com/Org/Repo.git'), { host: 'gitlab.example.com', org: 'Org', repo: 'Repo' });
  });
  it('returns null for text that is not a remote', () => {
    assert.equal(parseOrigin('not a url'), null);
    assert.equal(parseOrigin(''), null);
  });
});

describe('repoIdentity', () => {
  it('reads org, repo, branch and a loose ref commit', async () => {
    const dir = clone('loose', 'https://github.com/acme/Loose.git');
    const sha = git(dir, 'rev-parse', 'HEAD');
    assert.deepEqual(await repoIdentity(root, 'loose'), { folder: 'loose', org: 'acme', repo: 'Loose', commit: sha, defaultBranch: 'main' });
  });

  it('reads a packed ref', async () => {
    const dir = clone('packed', 'https://github.com/acme/packed');
    const sha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'pack-refs', '--all');
    const id = await repoIdentity(root, 'packed');
    assert.equal(id?.commit, sha);
    assert.equal(id?.defaultBranch, 'main');
  });

  it('a detached HEAD has the commit and no branch', async () => {
    const dir = clone('detached', 'https://github.com/acme/detached');
    const sha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '--detach');
    const id = await repoIdentity(root, 'detached');
    assert.equal(id?.commit, sha);
    assert.equal('defaultBranch' in (id as RepoIdentity), false);
  });

  it('an unborn branch has an empty commit', async () => {
    clone('unborn', 'https://github.com/acme/unborn', false);
    const id = await repoIdentity(root, 'unborn');
    assert.equal(id?.commit, '');
    assert.equal(id?.defaultBranch, 'main');
  });

  it('is null without an origin, for a non-GitHub host, for a .git file and for a missing folder', async () => {
    clone('noorigin', null);
    clone('gitlab', 'https://gitlab.com/acme/r.git');
    mkdirSync(join(root, 'gitfile'));
    writeFileSync(join(root, 'gitfile', '.git'), 'gitdir: /elsewhere\n');
    mkdirSync(join(root, 'plain'));
    for (const f of ['noorigin', 'gitlab', 'gitfile', 'plain', 'nothere']) assert.equal(await repoIdentity(root, f), null, f);
  });

  it('returns the new commit after the clone moves, from a loose ref and from a packed one', async () => {
    const dir = clone('moves', 'https://github.com/acme/moves');
    const first = (await repoIdentity(root, 'moves'))!.commit;
    writeFileSync(join(dir, 'b.txt'), 'y'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'two');
    const second = git(dir, 'rev-parse', 'HEAD');
    assert.notEqual(first, second);
    assert.equal((await repoIdentity(root, 'moves'))!.commit, second);
    git(dir, 'pack-refs', '--all');
    assert.equal((await repoIdentity(root, 'moves'))!.commit, second);
    writeFileSync(join(dir, 'c.txt'), 'z'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'three');
    assert.equal((await repoIdentity(root, 'moves'))!.commit, git(dir, 'rev-parse', 'HEAD'));
  });

  it('follows a changed origin and a checkout of another branch', async () => {
    const dir = clone('rewired', 'https://github.com/acme/old');
    assert.equal((await repoIdentity(root, 'rewired'))!.repo, 'old');
    git(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/new');
    assert.equal((await repoIdentity(root, 'rewired'))!.repo, 'new');
    git(dir, 'checkout', '-q', '-b', 'dev');
    writeFileSync(join(dir, 'd.txt'), 'd'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'dev');
    const id = (await repoIdentity(root, 'rewired'))!;
    assert.equal(id.defaultBranch, 'dev');
    assert.equal(id.commit, git(dir, 'rev-parse', 'HEAD'));
  });

  it('serves a repeated call from the cache and null after the folder is deleted', async () => {
    clone('gone', 'https://github.com/acme/gone');
    const a = await repoIdentity(root, 'gone');
    assert.equal(await repoIdentity(root, 'gone'), a);
    rmSync(join(root, 'gone'), { recursive: true, force: true });
    assert.equal(await repoIdentity(root, 'gone'), null);
  });

  it('never carries the credentials of the origin URL', async () => {
    const dir = clone('secret', 'https://x-access-token:ghp_SECRET123@github.com/acme/secret.git');
    assert.match(readFileSync(join(dir, '.git', 'config'), 'utf-8'), /ghp_SECRET123/);
    const id = await repoIdentity(root, 'secret');
    assert.equal(id?.repo, 'secret');
    assert.equal(JSON.stringify(id).includes('SECRET123'), false);
    assert.equal(JSON.stringify(id).includes('x-access-token'), false);
    const mid = id!;
    assert.equal(permalink(mid, 'a.txt', 1).includes('SECRET'), false);
  });
});

describe('links', () => {
  const SHA = 'a'.repeat(40);
  const id: RepoIdentity = { folder: 'f', org: 'Acme', repo: 'my.repo', commit: SHA, defaultBranch: 'main' };
  const base = `https://github.com/Acme/my.repo/blob/${SHA}`;

  it('encodes special paths', () => {
    assert.equal(permalink(id, 'deploy-workflows/ nightly-stats-cron.yaml'),
      `${base}/deploy-workflows/%20nightly-stats-cron.yaml`);
    assert.equal(permalink(id, 'analytics/dashboards/web-analytics/👑 Rewards/⭐ Rewards [TEMP].topic.yaml'),
      `${base}/analytics/dashboards/web-analytics/%F0%9F%91%91%20Rewards/%E2%AD%90%20Rewards%20%5BTEMP%5D.topic.yaml`);
    assert.equal(permalink(id, 'support-scripts/internal/mail-tester/test-body/attachmentÀ.txt'),
      `${base}/support-scripts/internal/mail-tester/test-body/attachment%C3%80.txt`);
  });

  it('encodes #, %, ? and keeps slashes', () => {
    assert.equal(permalink(id, 'a#b/c%d/e?f.go'), `${base}/a%23b/c%25d/e%3Ff.go`);
  });

  it('replaces a lone surrogate instead of throwing', () => {
    assert.equal(permalink(id, 'a\uD800b.go'), `${base}/a%EF%BF%BDb.go`);
  });

  it('anchors: none, single, range, equal and reversed, invalid', () => {
    assert.equal(permalink(id, 'x.go'), `${base}/x.go`);
    assert.equal(permalink(id, 'x.go', 5), `${base}/x.go#L5`);
    assert.equal(permalink(id, 'x.go', 5, 9), `${base}/x.go#L5-L9`);
    assert.equal(permalink(id, 'x.go', 5, 5), `${base}/x.go#L5`);
    assert.equal(permalink(id, 'x.go', 9, 5), `${base}/x.go#L9`);
    assert.equal(permalink(id, 'x.go', 0, 4), `${base}/x.go`);
    assert.equal(permalink(id, 'x.go', 1.5), `${base}/x.go`);
    assert.equal(permalink(id, 'x.go', NaN), `${base}/x.go`);
    assert.equal(permalink(id, 'x.go', undefined, 4), `${base}/x.go`);
  });

  it('adds ?plain=1 only with an anchor and only for rendered formats', () => {
    assert.equal(permalink(id, 'docs/R.MD', 3, 4), `${base}/docs/R.MD?plain=1#L3-L4`);
    assert.equal(permalink(id, 'data.csv', 2), `${base}/data.csv?plain=1#L2`);
    assert.equal(permalink(id, 'docs/R.md'), `${base}/docs/R.md`);
    assert.equal(permalink(id, 'x.go', 2), `${base}/x.go#L2`);
    assert.equal(permalink(id, 'notes.mdx', 2), `${base}/notes.mdx#L2`);
  });

  it('uses the commit override, then the clone commit, then the branch, then HEAD', () => {
    const other = 'b'.repeat(40);
    assert.equal(permalink(id, 'x.go', 1, undefined, other), `https://github.com/Acme/my.repo/blob/${other}/x.go#L1`);
    assert.match(permalink({ ...id, commit: '' }, 'x.go'), /\/blob\/main\/x\.go$/);
    assert.match(permalink({ ...id, commit: '', defaultBranch: undefined }, 'x.go'), /\/blob\/HEAD\/x\.go$/);
    assert.match(permalink({ ...id, commit: '' }, 'x.go', 1, undefined, other), new RegExp(`/blob/${other}/`));
  });

  it('treeLink: root, subdirectory, encoded, override, empty commit', () => {
    assert.equal(treeLink(id, ''), `https://github.com/Acme/my.repo/tree/${SHA}`);
    assert.equal(treeLink(id, 'src/a b'), `https://github.com/Acme/my.repo/tree/${SHA}/src/a%20b`);
    assert.equal(treeLink(id, 'src', 'c'.repeat(40)), `https://github.com/Acme/my.repo/tree/${'c'.repeat(40)}/src`);
    assert.equal(treeLink({ ...id, commit: '' }, ''), 'https://github.com/Acme/my.repo/tree/main');
  });

  it('repoLink', () => {
    assert.equal(repoLink(id), 'https://github.com/Acme/my.repo');
  });
});

describe('indexedCommits', () => {
  const PROJECT = 'indexed-commit';
  const SHA = 'c'.repeat(40);
  let tmp = '';
  let prev: string | undefined;
  const ctx = (): ServerContext => ({
    projectName: PROJECT, directoryPath: null, indexReady: true, startedAt: 0,
    indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
  });
  let blobs: ReturnType<typeof resolveStorage>['blobs'];

  before(async () => {
    prev = process.env.CODE_SEARCH_DATA_DIR;
    tmp = mkdtempSync(join(tmpdir(), 'cs-indexed-commit-'));
    process.env.CODE_SEARCH_DATA_DIR = tmp;
    resetServerConfig();
    blobs = resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs;
    await blobs.putJson('ok/index_meta.json', { lastIndexedSha: SHA, embeddingProvider: 'openai' });
    await blobs.putJson('pending/index_meta.json', { lastIndexedSha: SHA, embeddingProvider: 'pending' });
    await blobs.putJson('nothex/index_meta.json', { lastIndexedSha: 'main', embeddingProvider: 'openai' });
    await blobs.putJson('nosha/index_meta.json', { embeddingProvider: 'openai' });
  });
  after(() => {
    if (prev === undefined) delete process.env.CODE_SEARCH_DATA_DIR; else process.env.CODE_SEARCH_DATA_DIR = prev;
    resetServerConfig();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('gives the sha for an indexed repo and null for pending, non-hex, missing and absent files', async () => {
    const m = await indexedCommits(ctx(), {}, ['ok', 'pending', 'nothex', 'nosha', 'missing']);
    assert.deepEqual([...m], [['ok', SHA], ['pending', null], ['nothex', null], ['nosha', null], ['missing', null]]);
  });

  it('caches per retriever: a new retriever reads again, the same one does not', async () => {
    const r1 = {};
    assert.equal((await indexedCommits(ctx(), r1, ['late'])).get('late'), null);
    await blobs.putJson('late/index_meta.json', { lastIndexedSha: SHA, embeddingProvider: 'openai' });
    assert.equal((await indexedCommits(ctx(), r1, ['late'])).get('late'), null);
    assert.equal((await indexedCommits(ctx(), {}, ['late'])).get('late'), SHA);
  });
});
