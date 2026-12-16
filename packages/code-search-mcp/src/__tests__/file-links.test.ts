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

import { handleFileTool } from '../tools/files.js';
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
  it('is the second header row: the commit, the lines shown as the anchor; the credentials in the origin never appear', async () => {
    const rows = await ok('read_file', { repo: 'lnk', path: 'a.ts' });
    assert.equal(rows[1].startsWith('Language: '), true);
    assert.equal(rows[2], `Link: ${base()}/blob/${head}/a.ts#L1-L10`);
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
