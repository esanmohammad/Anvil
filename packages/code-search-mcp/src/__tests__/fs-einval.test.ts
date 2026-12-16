/**
 * Readers survive the EINVAL macOS (APFS) gives a call that resolves a symlink
 * while rename(2) replaces it (clone-versions.test.ts 'the link switch is
 * atomic' sees it on the Mac): the pin step of read_file and list_tree, and
 * readHead, repeat the call once. The failure is injected: the first call on
 * each path throws EINVAL.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { handleFileTool } from '../tools/files.js';
import { readHead } from '../fresh/clone-versions.js';
import { retryEinval } from '../fs-retry.js';
import { tmp } from './_harness.js';
import type { ServerContext } from '../server.js';

const SHA = 'a'.repeat(40);
let root: string;
const realRealpath = fs.promises.realpath;
const realReadFile = fs.promises.readFile;
const seen = new Set<string>();
const einval = (): Error => Object.assign(new Error('EINVAL: invalid argument, readlink'), { code: 'EINVAL', syscall: 'readlink' });

before(() => {
  root = tmp('einval-');
  const v = join(root, '.versions', 'w', `1-${SHA.slice(0, 12)}`);
  mkdirSync(join(v, '.git'), { recursive: true });
  writeFileSync(join(v, '.git', 'HEAD'), `${SHA}\n`);
  writeFileSync(join(v, 'a.txt'), 'hello einval\n');
  symlinkSync(join('.versions', 'w', `1-${SHA.slice(0, 12)}`), join(root, 'w'));
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  fs.promises.realpath = (async (p: fs.PathLike, o?: fs.EncodingOption) => {
    if (!seen.has(`r ${String(p)}`)) { seen.add(`r ${String(p)}`); throw einval(); }
    return realRealpath(p, o as never);
  }) as typeof fs.promises.realpath;
  fs.promises.readFile = (async (p: fs.PathLike | fs.promises.FileHandle, o?: never) => {
    if (typeof p === 'string' && p.endsWith('HEAD') && !seen.has(`f ${p}`)) { seen.add(`f ${p}`); throw einval(); }
    return realReadFile(p, o);
  }) as typeof fs.promises.readFile;
  syncBuiltinESMExports();
});
after(() => {
  fs.promises.realpath = realRealpath;
  fs.promises.readFile = realReadFile;
  syncBuiltinESMExports();
  delete process.env.CODE_SEARCH_FILE_TOOLS;
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  rmSync(root, { recursive: true, force: true });
});

const ctx = (): ServerContext => ({
  projectName: 'einval', directoryPath: root, indexReady: false, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});

describe('EINVAL while a link is replaced', () => {
  it('retryEinval repeats EINVAL once, and nothing else', async () => {
    let n = 0;
    assert.equal(await retryEinval(async () => { if (n++ === 0) throw einval(); return 'ok'; }), 'ok');
    n = 0;
    await assert.rejects(retryEinval(async () => { n++; throw einval(); }), /EINVAL/);
    assert.equal(n, 2);
    n = 0;
    await assert.rejects(retryEinval(async () => { n++; throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), /x/);
    assert.equal(n, 1);
  });

  it('read_file and list_tree pin the folder although the first realpath fails with EINVAL', async () => {
    seen.clear();
    const read = (await handleFileTool('read_file', { repo: 'w', path: 'a.txt' }, ctx())) as { content: Array<{ text: string }>; isError?: boolean };
    assert.ok(read && !read.isError, read?.content[0].text);
    assert.match(read.content[0].text, /hello einval/);
    seen.clear();
    const tree = (await handleFileTool('list_tree', { repo: 'w' }, ctx())) as { content: Array<{ text: string }>; isError?: boolean };
    assert.ok(tree && !tree.isError, tree?.content[0].text);
    assert.match(tree.content[0].text, /a\.txt/);
  });

  it('readHead reads HEAD although the first read fails with EINVAL', async () => {
    seen.clear();
    assert.deepEqual(await readHead(join(root, 'w')), { commit: SHA });
  });
});
