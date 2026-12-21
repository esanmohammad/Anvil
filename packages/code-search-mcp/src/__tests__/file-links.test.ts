/**
 * The Link: header line of read_file and list_tree (tools/files.ts): a permalink at the clone's HEAD with the range read as anchor,
 * encoded paths, ?plain=1 for rendered files, no anchor for an empty file, a
 * symlink or a read from a byte offset, and no line without a GitHub origin,
 * for an empty repository or for an error.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { handleFileTool, setRefStore } from '../tools/files.js';
import { GIT_RUNS } from '../tools/tracked-files.js';
import type { RefStore, RefTarget } from '../ref-cache.js';
import type { ServerContext } from '../server.js';
import { tmp, makeRepo } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' }).toString().trim();

let root = '';
let src = '';
let head = '';
let stash: Record<string, string | undefined> = {};
const KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR'];

const ctx = (): ServerContext => ({
  projectName: 'file-links', directoryPath: src, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});
const call = async (tool: string, args: Record<string, unknown>): Promise<Result> => (await handleFileTool(tool, args, ctx())) as Result;
const ok = async (tool: string, args: Record<string, unknown>): Promise<string[]> => {
  const r = await call(tool, args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return r.content[0].text.split('\n');
};
const linkOf = (rows: string[]): string | undefined => rows.find((l) => l.startsWith('Link: '));

before(() => {
  for (const k of KEYS) stash[k] = process.env[k];
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  root = tmp('cs-flinks-');
  src = join(root, 'sources');
  mkdirSync(src);
  const lnk = makeRepo(src, 'lnk', {
    'a.ts': Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n',
    'README.md': '# t\n\nbody\n',
    'empty.txt': '',
    'long.txt': `${'y'.repeat(300_000)}\nafter\n`,
    'dir with space/file #1 %20 é.ts': 'x\n',
    'sub/deep/f.txt': 'f\n',
  });
  symlinkSync('a.ts', join(lnk, 'link-in'));
  git(lnk, 'add', '-A');
  git(lnk, 'commit', '-q', '-m', 'link');
  git(lnk, 'remote', 'add', 'origin', 'https://x-access-token:SECRET@github.com/acme/lnk.git');
  head = git(lnk, 'rev-parse', 'HEAD');
  makeRepo(src, 'noorigin', { 'a.txt': 'a\n' });
  mkdirSync(join(src, 'unborn'));
  git(join(src, 'unborn'), 'init', '-q', '-b', 'main');
  git(join(src, 'unborn'), 'remote', 'add', 'origin', 'https://github.com/acme/unborn.git');
});

after(() => {
  rmSync(root, { recursive: true, force: true });
  for (const k of KEYS) { if (stash[k] === undefined) delete process.env[k]; else process.env[k] = stash[k]; }
});

const base = () => `https://github.com/acme/lnk`;

describe('read_file Link line', () => {
  it('is the header row after the Commit line: the commit, the lines shown as the anchor; the credentials in the origin never appear', async () => {
    const rows = await ok('read_file', { repo: 'lnk', path: 'a.ts' });
    assert.equal(rows[1].startsWith('Language: '), true);
    assert.equal(rows[2].startsWith('Commit: '), true);
    assert.equal(rows[3], `Link: ${base()}/blob/${head}/a.ts#L1-L10`);
    assert.doesNotMatch(rows.join('\n'), /SECRET|x-access-token/);
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'a.ts', startLine: 3, endLine: 5 })), `Link: ${base()}/blob/${head}/a.ts#L3-L5`);
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'a.ts', startLine: 4, endLine: 4 })), `Link: ${base()}/blob/${head}/a.ts#L4`);
  });

  it('a rendered file gets ?plain=1; a path with a space, #, % and an accent is encoded', async () => {
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'README.md' })), `Link: ${base()}/blob/${head}/README.md?plain=1#L1-L3`);
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'dir with space/file #1 %20 é.ts' })),
      `Link: ${base()}/blob/${head}/dir%20with%20space/file%20%231%20%2520%20%C3%A9.ts#L1`);
  });

  it('an empty file and a symlink: a link without an anchor; from a byte offset: the start line only', async () => {
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'empty.txt' })), `Link: ${base()}/blob/${head}/empty.txt`);
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'link-in' })), `Link: ${base()}/blob/${head}/link-in`);
    const first = await ok('read_file', { repo: 'lnk', path: 'long.txt', startLine: 1, endLine: 2 });
    assert.equal(linkOf(first), `Link: ${base()}/blob/${head}/long.txt#L1`, 'a line over the byte limit shows one line');
    const next = first[1].match(/startByte (\d+)/)![1];
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'long.txt', startLine: 1, endLine: 2, startByte: Number(next) })), `Link: ${base()}/blob/${head}/long.txt#L1`);
  });

  it('no origin, or an error: no Link line', async () => {
    assert.equal(linkOf(await ok('read_file', { repo: 'noorigin', path: 'a.txt' })), undefined);
    const r = await call('read_file', { repo: 'lnk', path: 'nope.txt' });
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.content[0].text, /Link:/);
  });

  it('follows a new commit in the clone', async () => {
    const dir = join(src, 'lnk');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'more'], { cwd: dir });
    const newHead = git(dir, 'rev-parse', 'HEAD');
    assert.notEqual(newHead, head);
    assert.equal(linkOf(await ok('read_file', { repo: 'lnk', path: 'a.ts', startLine: 2, endLine: 2 })), `Link: ${base()}/blob/${newHead}/a.ts#L2`);
    head = newHead;
  });
});

describe('read_file Commit line', () => {
  const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  let c1 = '';
  let c2 = '';
  const commitRow = (rows: string[]): string => rows.find((l) => l.startsWith('Commit: '))!;
  const at = (kind: 'tree' | 'default', commit: string): RefStore => ({
    acquire: async () => ({
      target: (kind === 'tree'
        ? { kind, folder: 'dated', commit, dir: join(src, 'dated'), zoektFolder: 'dated' }
        : { kind, folder: 'dated', commit }) as RefTarget,
      release: () => {},
    }),
  });
  const commitAt = (dir: string, when: string, msg: string): string => {
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } });
    return git(dir, 'rev-parse', 'HEAD');
  };

  before(() => {
    const d = makeRepo(src, 'dated', { 'a.txt': 'one\ntwo\nthree\nfour\nfive\n', 'empty.txt': '' });
    git(d, 'remote', 'add', 'origin', 'https://github.com/acme/dated.git');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--amend', '--no-edit', '--date=2026-03-04T05:06:07+02:00'], { cwd: d, env: { ...process.env, GIT_COMMITTER_DATE: '2026-03-04T05:06:07+02:00' } });
    c1 = git(d, 'rev-parse', 'HEAD');
    c2 = commitAt(d, '2026-05-06T07:08:09-04:00', 'second');
  });
  after(() => setRefStore(null));

  it('follows the Language line: the clone\'s HEAD commit and its committer date in UTC', async () => {
    const rows = await ok('read_file', { repo: 'dated', path: 'a.txt' });
    assert.equal(rows[1].startsWith('Language: '), true);
    assert.equal(rows[2], `Commit: ${c2} · 2026-05-06T11:08:09Z`);
    assert.equal(rows[3], `Link: ${base().replace('lnk', 'dated')}/blob/${c2}/a.txt#L1-L5`);
  });

  it('is on a paged answer, on a read from a byte offset, on an empty file and on a symlink', async () => {
    for (const args of [{ path: 'a.txt', startLine: 3, endLine: 4 }, { path: 'a.txt', startLine: 2, endLine: 2, startByte: 1 }, { path: 'empty.txt' }]) {
      const rows = await ok('read_file', { repo: 'dated', ...args });
      assert.equal(rows[1].startsWith('Language: '), true);
      assert.equal(rows[2], `Commit: ${c2} · 2026-05-06T11:08:09Z`, JSON.stringify(args));
    }
    assert.equal(commitRow(await ok('read_file', { repo: 'lnk', path: 'link-in' })), `Commit: ${head} · ${commitRow(await ok('read_file', { repo: 'lnk', path: 'a.ts' })).split(' · ')[1]}`);
    assert.equal((await ok('read_file', { repo: 'lnk', path: 'link-in' }))[2].startsWith('Commit: '), true);
  });

  it('a clone with no GitHub origin has it too; an error has none', async () => {
    assert.match(commitRow(await ok('read_file', { repo: 'noorigin', path: 'a.txt' })), /^Commit: [0-9a-f]{40} · /);
    const r = await call('read_file', { repo: 'dated', path: 'nope.txt' });
    assert.doesNotMatch(r.content[0].text, /Commit:/);
  });

  it('a ref read shows the commit the ref resolved to, not the clone\'s HEAD; the default branch shows the clone\'s', async () => {
    setRefStore(at('tree', c1));
    const rows = await ok('read_file', { repo: 'dated', path: 'a.txt', ref: 'v1' });
    assert.equal(rows[2], `Commit: ${c1} · 2026-03-04T03:06:07Z`);
    assert.match(rows[3], new RegExp(`^Link: .*/blob/${c1}/a\\.txt`));
    assert.equal((await ok('read_file', { repo: 'dated', path: 'empty.txt', ref: 'v1' }))[2], `Commit: ${c1} · 2026-03-04T03:06:07Z`);
    setRefStore(at('default', c2));
    assert.equal((await ok('read_file', { repo: 'dated', path: 'a.txt', ref: 'main' }))[2], `Commit: ${c2} · 2026-05-06T11:08:09Z`);
  });

  it('a commit git does not have shows the SHA without a date', async () => {
    setRefStore(at('tree', 'a'.repeat(40)));
    assert.equal((await ok('read_file', { repo: 'dated', path: 'a.txt', ref: 'gone' }))[2], `Commit: ${'a'.repeat(40)}`);
  });

  it('the date is kept per commit: a repeated read starts no git process; the date format is ISO 8601 UTC', async () => {
    await ok('read_file', { repo: 'dated', path: 'a.txt' });
    const before = GIT_RUNS.count;
    for (let i = 0; i < 3; i++) await ok('read_file', { repo: 'dated', path: 'a.txt', startLine: i + 1 });
    assert.equal(GIT_RUNS.count - before, 0);
    assert.match(commitRow(await ok('read_file', { repo: 'dated', path: 'a.txt' })).split(' · ')[1], DATE);
  });
});

describe('list_tree Link line', () => {
  it('after the entries line: the tree at HEAD, for the root and for a subdirectory', async () => {
    const root = await ok('list_tree', { repo: 'lnk' });
    assert.match(root[1], /^\d+ entries · depth 1 · truncated: no$/);
    assert.equal(root[2], `Link: ${base()}/tree/${head}`);
    assert.equal(linkOf(await ok('list_tree', { repo: 'lnk', path: 'sub/deep' })), `Link: ${base()}/tree/${head}/sub/deep`);
    assert.equal(linkOf(await ok('list_tree', { repo: 'lnk', path: 'dir with space' })), `Link: ${base()}/tree/${head}/dir%20with%20space`);
  });

  it('no origin, or a repository with no commit: no Link line', async () => {
    assert.equal(linkOf(await ok('list_tree', { repo: 'noorigin' })), undefined);
    assert.equal(linkOf(await ok('list_tree', { repo: 'unborn' })), undefined);
  });
});
