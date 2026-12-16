/**
 * fresh/clone-versions.ts against real git: a retired version is never
 * modified by later updates, the link switch is atomic for a reader in
 * another process, garbage collection rules, layout conversion and its
 * inverse, the writer lock, and the clone-update CLI. Seeded cases print
 * their seed (PROPERTY_SEED reruns one).
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import {
  FRESH_LIMITS, cloneUpdateMain, convertLayout, gcVersions, readHead, switchLink, tryLock, unconvertLayout, updateClone, validFolder, versionSeen,
} from '../fresh/clone-versions.js';
import { gitEnv } from '../git-exec.js';
import { cloneInto, commitPush, diffDigest, digest, head, makeOrigin, serverUrlOf, type Origin } from './_fresh-fixture.js';
import { tmp } from './_harness.js';
import { git, propertySeed, rng } from './_zoekt.js';

const DEFAULTS = { ...FRESH_LIMITS };
let dir: string;
let root: string;
let env: Record<string, string>;
const fetchUrl = (o: Origin): string => `${serverUrlOf(dir)}/${o.org}/${o.repo}.git`;

before(() => { dir = tmp('cv-'); });
after(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  Object.assign(FRESH_LIMITS, DEFAULTS);
  versionSeen.clear();
  rmSync(join(dir, 'root'), { recursive: true, force: true });
  rmSync(join(dir, 'origins'), { recursive: true, force: true });
  rmSync(join(dir, 'work'), { recursive: true, force: true });
  root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  env = gitEnv({ home: join(dir, 'home'), serverUrl: serverUrlOf(dir), token: null });
});

function seeded<T>(name: string, fn: (seed: number, r: () => number) => Promise<T>): (t: { diagnostic(m: string): void }) => Promise<T> {
  return async (t) => {
    const seed = propertySeed();
    t.diagnostic(`seed ${seed}`);
    try { return await fn(seed, rng(seed)); } catch (e) {
      (e as Error).message = `[${name} seed ${seed}] ${(e as Error).message}`;
      throw e;
    }
  };
}

describe('updateClone', () => {
  it('a retired version is unchanged (inode, size, mode, mtime, content) after 20 updates', seeded('retired version', async (_seed, r) => {
    const o = makeOrigin(dir, 'acme', 'app', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.txt`, `v0 ${i}\n`])));
    cloneInto(root, 'app', o);
    await convertLayout(root);
    const retired: Array<{ path: string; digest: Map<string, string> }> = [];
    for (let k = 1; k <= 20; k++) {
      const cur = realpathSync(join(root, 'app'));
      retired.push({ path: cur, digest: digest(cur) });
      const files: Record<string, string | null> = {};
      const chmod: string[] = [];
      for (let i = 0; i < 12; i++) {
        const x = r();
        if (x < 0.3) files[`f${i}.txt`] = `v${k} ${i} ${r()}\n`;
        else if (x < 0.35 && existsSync(join(o.work, `f${i}.txt`))) files[`f${i}.txt`] = null;
        else if (x < 0.4 && existsSync(join(o.work, `f${i}.txt`))) chmod.push(`f${i}.txt`);
      }
      files[`new/n${k}.txt`] = `added ${k}\n`;
      const oid = commitPush(o, files, { chmod });
      const res = await updateClone({ root, folder: 'app', oid, branch: 'main', fetchUrl: fetchUrl(o), env });
      assert.equal(res.outcome, 'advanced');
      assert.equal(head(join(root, 'app')), oid);
      assert.equal(readFileSync(join(root, 'app', `new/n${k}.txt`), 'utf-8'), `added ${k}\n`);
      for (const old of retired) assert.deepEqual(diffDigest(old.digest, digest(old.path)), [], `version ${old.path} changed`);
    }
    // The working tree of the newest version is the origin's.
    assert.equal(git(join(root, 'app'), 'status', '--porcelain'), '');
  }));

  it('force-push to an unrelated commit and a renamed default branch', async () => {
    const o = makeOrigin(dir, 'acme', 'app');
    cloneInto(root, 'app', o);
    await convertLayout(root);
    git(o.work, 'checkout', '-q', '--orphan', 'trunk');
    git(o.work, 'rm', '-q', '-rf', '.');
    const oid = commitPush(o, { 'other.txt': 'unrelated\n' });
    const res = await updateClone({ root, folder: 'app', oid, branch: 'trunk', fetchUrl: fetchUrl(o), env });
    assert.equal(res.outcome, 'advanced');
    assert.equal(head(join(root, 'app')), oid);
    assert.equal((await readHead(join(root, 'app')))?.branch, 'trunk');
    assert.ok(!existsSync(join(root, 'app', 'a.txt')));
  });

  it('a failure leaves the link as it was and removes the new directory', async () => {
    const o = makeOrigin(dir, 'acme', 'app');
    cloneInto(root, 'app', o);
    await convertLayout(root);
    const before = realpathSync(join(root, 'app'));
    await assert.rejects(updateClone({ root, folder: 'app', oid: 'f'.repeat(40), branch: 'main', fetchUrl: fetchUrl(o), env }));
    assert.equal(realpathSync(join(root, 'app')), before);
    assert.deepEqual(readdirSync(join(root, '.versions', 'app')), [before.split('/').pop()]);
    // A hook failing after the copy, too.
    const oid = commitPush(o, { 'a.txt': 'two\n' });
    await assert.rejects(updateClone({ root, folder: 'app', oid, branch: 'main', fetchUrl: fetchUrl(o), env, hooks: { afterCopy: () => { throw new Error('boom'); } } }));
    assert.equal(realpathSync(join(root, 'app')), before);
    assert.equal(readdirSync(join(root, '.versions', 'app')).length, 1);
  });

  it('refuses a folder that is not a link, and names that leave the root', async () => {
    const o = makeOrigin(dir, 'acme', 'app');
    cloneInto(root, 'app', o);
    await assert.rejects(updateClone({ root, folder: 'app', oid: head(o.work), fetchUrl: fetchUrl(o), env }), /not a versioned clone/);
    for (const bad of ['../x', '.versions', 'a/b', '']) {
      await assert.rejects(updateClone({ root, folder: bad, oid: head(o.work), fetchUrl: fetchUrl(o), env }), /not a repo folder/);
    }
    await assert.rejects(updateClone({ root, folder: 'app', oid: '--upload-pack=x', fetchUrl: fetchUrl(o), env }), /not a commit/);
    await assert.rejects(updateClone({ root, folder: 'app', oid: head(o.work), branch: '-x;y', fetchUrl: fetchUrl(o), env }), /not a branch/);
  });

  it('the link switch is atomic: 10,000 realpath calls in another process during 200 swaps never fail', seeded('atomic', async (_seed, r) => {
    mkdirSync(join(root, '.versions', 'app', '1-aaaaaaaaaaaa'), { recursive: true });
    mkdirSync(join(root, '.versions', 'app', '2-bbbbbbbbbbbb'), { recursive: true });
    writeFileSync(join(root, '.versions', 'app', '1-aaaaaaaaaaaa', 'id'), 'A');
    writeFileSync(join(root, '.versions', 'app', '2-bbbbbbbbbbbb', 'id'), 'B');
    await switchLink(root, 'app', '1-aaaaaaaaaaaa');
    // The reader spreads its 10,000 calls over about 2 s; the 200 swaps land within that.
    const script = `
      const fs = require('fs');
      const p = ${JSON.stringify(join(root, 'app'))};
      const errors = {}; let a = 0, b = 0;
      process.stdout.write('go\\n');
      for (let i = 0; i < 10000; i++) {
        const until = process.hrtime.bigint() + 200000n; while (process.hrtime.bigint() < until) {}
        try { const id = fs.readFileSync(fs.realpathSync(p) + '/id', 'utf8'); if (id === 'A') a++; else if (id === 'B') b++; else errors.other = (errors.other || 0) + 1; }
        catch (e) { errors[e.code + ' ' + e.syscall] = (errors[e.code + ' ' + e.syscall] || 0) + 1; }
      }
      process.stdout.write(JSON.stringify({ errors, a, b }) + '\\n');`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    let started!: () => void;
    const go = new Promise<void>((res) => { started = res; });
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); if (out.includes('go\n')) started(); });
    let running = true;
    const exited = new Promise<void>((res) => child.on('exit', () => { running = false; res(); }));
    await go;
    let swaps = 0;
    for (; swaps < 200; swaps++) {
      await switchLink(root, 'app', swaps % 2 === 0 ? '2-bbbbbbbbbbbb' : '1-aaaaaaaaaaaa');
      await new Promise((res) => setTimeout(res, 2 + Math.floor(r() * 6)));
    }
    const overlapped = running;
    await exited;
    const res = JSON.parse(out.split('\n')[1]);
    assert.ok(overlapped, 'the reader ended before the 200th swap');
    assert.deepEqual(res.errors, {}, `failed calls: ${JSON.stringify(res.errors)}`);
    assert.equal(res.a + res.b, 10_000);
    assert.ok(res.a > 0 && res.b > 0);
    // No temp links left behind.
    assert.deepEqual(readdirSync(root).filter((n) => n.includes('.lnk-')), []);
  }));
});

describe('garbage collection', () => {
  async function threeVersions(): Promise<{ o: Origin; paths: string[] }> {
    const o = makeOrigin(dir, 'acme', 'app');
    cloneInto(root, 'app', o);
    await convertLayout(root);
    const paths = [realpathSync(join(root, 'app'))];
    for (let i = 0; i < 2; i++) {
      const oid = commitPush(o, { 'a.txt': `v${i}\n` });
      await updateClone({ root, folder: 'app', oid, branch: 'main', fetchUrl: fetchUrl(o), env, now: () => clock });
      paths.push(realpathSync(join(root, 'app')));
    }
    return { o, paths };
  }
  let clock = 0;
  beforeEach(() => { clock = 1_000_000; });

  it('keeps a retired version for 10 minutes, never deletes the current one', async () => {
    const { paths } = await threeVersions();
    let r = await gcVersions(root, { now: () => clock, indexing: () => false });
    assert.equal(r.removed, 0);
    assert.equal(r.versionsOnDisk, 3);
    clock += FRESH_LIMITS.retiredKeepMs - 1;
    assert.equal((await gcVersions(root, { now: () => clock, indexing: () => false })).removed, 0);
    clock += 1;
    r = await gcVersions(root, { now: () => clock, indexing: () => false });
    assert.equal(r.removed, 2);
    assert.equal(r.versionsOnDisk, 1);
    assert.ok(existsSync(paths[2]) && !existsSync(paths[0]) && !existsSync(paths[1]));
  });

  it('never deletes while an index run is going', async () => {
    await threeVersions();
    clock += FRESH_LIMITS.retiredKeepMs * 3;
    assert.equal((await gcVersions(root, { now: () => clock, indexing: () => true })).removed, 0);
    assert.equal((await gcVersions(root, { now: () => clock, indexing: () => false })).removed, 2);
  });

  it('a version found unused counts as retired when first seen (another process retired it)', async () => {
    await threeVersions();
    versionSeen.clear();
    clock += FRESH_LIMITS.retiredKeepMs * 3;
    assert.equal((await gcVersions(root, { now: () => clock, indexing: () => false })).removed, 0);
    clock += FRESH_LIMITS.retiredKeepMs;
    assert.equal((await gcVersions(root, { now: () => clock, indexing: () => false })).removed, 2);
  });

  it('a pruned repo (link removed) loses every version after the wait; old tmp-* go', async () => {
    await threeVersions();
    mkdirSync(join(root, '.versions', 'app', 'tmp-abc'));
    const old = (clock - FRESH_LIMITS.lockStaleMs - 1000) / 1000;
    utimesSync(join(root, '.versions', 'app', 'tmp-abc'), old, old);
    mkdirSync(join(root, '.versions', 'app', 'tmp-new'));
    rmSync(join(root, 'app'));
    await gcVersions(root, { now: () => Date.now(), indexing: () => false });
    assert.ok(!existsSync(join(root, '.versions', 'app', 'tmp-abc')));
    assert.ok(existsSync(join(root, '.versions', 'app', 'tmp-new')));
    rmSync(join(root, '.versions', 'app', 'tmp-new'), { recursive: true });
    clock += FRESH_LIMITS.retiredKeepMs * 2;
    const r = await gcVersions(root, { now: () => clock, indexing: () => false });
    assert.equal(r.versionsOnDisk, 0);
    assert.ok(!existsSync(join(root, '.versions', 'app')));
  });
});

describe('layout conversion', () => {
  it('on is idempotent, off is idempotent, and on then off restores the root exactly', async () => {
    const a = makeOrigin(dir, 'acme', 'a');
    const b = makeOrigin(dir, 'acme', 'b');
    cloneInto(root, 'a', a);
    cloneInto(root, 'b', b);
    mkdirSync(join(root, 'not-a-repo'));
    writeFileSync(join(root, 'not-a-repo', 'x'), 'x');
    writeFileSync(join(root, '.repo-meta.tsv'), 'meta\n');
    const before = digest(root);
    assert.equal(await convertLayout(root), 2);
    assert.ok(lstatSync(join(root, 'a')).isSymbolicLink());
    assert.equal(head(join(root, 'a')), head(a.work));
    const on = digest(root);
    assert.equal(await convertLayout(root), 0);
    assert.deepEqual(diffDigest(on, digest(root)), []);
    assert.ok(lstatSync(join(root, 'not-a-repo')).isDirectory());
    assert.equal(await unconvertLayout(root), 2);
    assert.deepEqual(diffDigest(before, digest(root)), []);
    assert.equal(await unconvertLayout(root), 0);
    assert.deepEqual(diffDigest(before, digest(root)), []);
  });

  it('off after updates keeps the current version, drops retired and pruned ones', async () => {
    const a = makeOrigin(dir, 'acme', 'a');
    const b = makeOrigin(dir, 'acme', 'b');
    cloneInto(root, 'a', a);
    cloneInto(root, 'b', b);
    await convertLayout(root);
    const oid = commitPush(a, { 'a.txt': 'new\n' });
    await updateClone({ root, folder: 'a', oid, branch: 'main', fetchUrl: fetchUrl(a), env });
    rmSync(join(root, 'b')); // pruned by the sync
    await unconvertLayout(root);
    assert.ok(lstatSync(join(root, 'a')).isDirectory());
    assert.equal(head(join(root, 'a')), oid);
    assert.ok(!existsSync(join(root, 'b')) && !existsSync(join(root, '.versions')) && !existsSync(join(root, '.locks')));
  });
});

describe('writer lock', () => {
  it('one holder at a time; release frees it; a stale lock is taken over; only the owner releases', async () => {
    let clock = Date.parse('2026-12-12T10:00:00Z');
    const now = (): number => clock;
    const l1 = await tryLock(root, 'app', 'poller', now);
    assert.ok(l1);
    assert.match(readFileSync(join(root, '.locks', 'app', 'owner'), 'utf-8'), /^poller \d+ 2026-12-12T10:00:00.000Z /);
    assert.equal(await tryLock(root, 'app', 'sync', now), null);
    clock += FRESH_LIMITS.lockStaleMs;
    const l2 = await tryLock(root, 'app', 'sync', now);
    assert.ok(l2, 'stale lock taken over');
    await l1!.release(); // the old owner's release leaves the new lock alone
    assert.ok(existsSync(join(root, '.locks', 'app')));
    await l2!.release();
    assert.ok(!existsSync(join(root, '.locks', 'app')));
    // A lock with no owner file (bash mkdir) is judged by its mtime.
    mkdirSync(join(root, '.locks', 'app'));
    assert.equal(await tryLock(root, 'app', 'poller'), null);
  });
});

describe('dot-prefixed repo folders (such as .github-private)', () => {
  it('only the layout\'s own names are refused; a dot folder is converted, updated by the CLI, and converted back', async () => {
    for (const ok of ['.github-private', '.github', '..x', 'a.lnk-1']) assert.equal(validFolder(ok), true, ok);
    for (const bad of ['', '.', '..', '.versions', '.locks', '.repo-meta.tsv', '.repo-meta.tsv.tmp', '.github-private.lnk-12345', '.x.lnk-0af', 'a/b', 'a\\b']) assert.equal(validFolder(bad), false, bad);
    const o = makeOrigin(dir, 'acme', '.github-private');
    cloneInto(root, '.github-private', o);
    writeFileSync(join(root, '.repo-meta.tsv'), 'meta\n');
    assert.equal(await convertLayout(root), 1);
    assert.ok(lstatSync(join(root, '.github-private')).isSymbolicLink());
    const oid = commitPush(o, { 'a.txt': 'advanced\n' });
    const lines: string[] = [];
    await cloneUpdateMain(['--root', root], {
      stdin: Readable.from(['.github-private\n']), out: (l) => lines.push(l),
      env: { PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir), GITHUB_TOKEN: 'x' },
    });
    assert.deepEqual(lines, ['.github-private\tadvanced']);
    assert.equal(head(join(root, '.github-private')), oid);
    assert.equal(await unconvertLayout(root), 1);
    assert.ok(lstatSync(join(root, '.github-private')).isDirectory());
  });
});

describe('clone-update CLI', () => {
  it('advanced, same, skipped-locked and failed per folder; the token never appears', async () => {
    const a = makeOrigin(dir, 'acme', 'a');
    const b = makeOrigin(dir, 'acme', 'b');
    const c = makeOrigin(dir, 'acme', 'c');
    for (const o of [a, b, c]) cloneInto(root, o.repo, o);
    cloneInto(root, 'gone', makeOrigin(dir, 'acme', 'gone'));
    await convertLayout(root);
    rmSync(join(dir, 'origins', 'acme', 'gone.git'), { recursive: true });
    const oid = commitPush(a, { 'a.txt': 'advanced\n' });
    const lock = await tryLock(root, 'c', 'poller');
    const lines: string[] = [];
    const code = await cloneUpdateMain(['--root', root, '--concurrency', '2'], {
      stdin: Readable.from(['a\nb\n', 'c\ngone\n../x\n']),
      out: (l) => lines.push(l),
      env: { PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir), GITHUB_TOKEN: 'ghp_SECRETSECRET' },
    });
    await lock!.release();
    assert.equal(code, 0);
    const by = Object.fromEntries(lines.map((l) => l.split('\t')));
    assert.equal(by.a, 'advanced');
    assert.equal(by.b, 'same');
    assert.equal(by.c, 'skipped-locked');
    assert.match(by.gone, /^failed /);
    assert.match(by['../x'], /^failed /);
    assert.equal(head(join(root, 'a')), oid);
    assert.doesNotMatch(lines.join('\n'), /SECRETSECRET/);
    assert.deepEqual(readdirSync(join(root, '.locks')), []);
    // An empty origin is "same", not a failure.
    const e = makeOrigin(dir, 'acme', 'e');
    cloneInto(root, 'e', e);
    await convertLayout(root);
    rmSync(e.bare, { recursive: true });
    git(dir, 'init', '-q', '--bare', e.bare);
    const out2: string[] = [];
    await cloneUpdateMain(['--root', root], { stdin: Readable.from(['e\n']), out: (l) => out2.push(l), env: { PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir) } });
    assert.deepEqual(out2, ['e\tsame']);
    assert.equal(await cloneUpdateMain(['--bogus'], { stdin: Readable.from([]), out: () => {} }), 2);
  });
});

describe('a writer whose lock went stale', () => {
  /** An origin with commit one cloned into root/app, then two more commits (c2, c3). */
  async function setup(): Promise<{ o: Origin; c2: string; c3: string }> {
    const o = makeOrigin(dir, 'acme', 'app');
    cloneInto(root, 'app', o);
    await convertLayout(root);
    const c2 = commitPush(o, { 'a.txt': 'two\n' });
    const c3 = commitPush(o, { 'a.txt': 'three\n' });
    return { o, c2, c3 };
  }

  it('never moves the clone back: the poller\'s update is discarded after a sync took its lock over and advanced the clone', async () => {
    const { o, c2, c3 } = await setup();
    FRESH_LIMITS.lockStaleMs = 200;
    const pollerLock = (await tryLock(root, 'app', 'poller'))!;
    let release!: () => void;
    const slow = new Promise<void>((res) => { release = res; });
    // The poller saw c2 and holds the lock; its update stalls before the link moves.
    const poller = updateClone({ root, folder: 'app', oid: c2, branch: 'main', fetchUrl: fetchUrl(o), env, lock: pollerLock, hooks: { beforeLink: () => slow } });
    const settled = poller.then(() => null, (e: Error) => e);
    await new Promise((res) => setTimeout(res, 400));
    const syncLock = await tryLock(root, 'app', 'sync');
    assert.ok(syncLock, 'the stale lock is taken over');
    const s = await updateClone({ root, folder: 'app', fetchUrl: fetchUrl(o), env, lock: syncLock });
    await syncLock.release();
    assert.equal(s.to, c3);
    release();
    const err = await settled;
    await pollerLock.release();
    assert.match(String(err), /taken over|another writer/);
    assert.equal(head(join(root, 'app')), c3, 'the clone stays at the sync\'s commit');
    assert.deepEqual(readdirSync(join(root, '.versions', 'app')).filter((n) => !/^\d+-[0-9a-f]{12}$/.test(n)), [], 'no discarded version is left');
    assert.deepEqual(readdirSync(join(root, '.versions', 'app')).map((n) => n.slice(0, 1)).sort(), ['1', '3'], 'c1 and the sync\'s c3; the poller\'s version 2 is gone');
  });

  it('without the lock handle, a link that moved since the update started still discards it', async () => {
    const { o, c2, c3 } = await setup();
    let release!: () => void;
    const slow = new Promise<void>((res) => { release = res; });
    const poller = updateClone({ root, folder: 'app', oid: c2, branch: 'main', fetchUrl: fetchUrl(o), env, hooks: { beforeLink: () => slow } });
    const settled = poller.then(() => null, (e: Error) => e);
    await new Promise((res) => setTimeout(res, 300));
    const s = await updateClone({ root, folder: 'app', fetchUrl: fetchUrl(o), env });
    assert.equal(s.to, c3);
    release();
    assert.match(String(await settled), /another writer/);
    assert.equal(head(join(root, 'app')), c3);
  });

  it('an update past its deadline is discarded and leaves the link alone', async () => {
    const { o, c2 } = await setup();
    const before = realpathSync(join(root, 'app'));
    await assert.rejects(updateClone({ root, folder: 'app', oid: c2, branch: 'main', fetchUrl: fetchUrl(o), env, deadline: Date.now() - 1 }), /time limit/);
    assert.equal(realpathSync(join(root, 'app')), before);
    assert.equal(readdirSync(join(root, '.versions', 'app')).length, 1);
  });
});
