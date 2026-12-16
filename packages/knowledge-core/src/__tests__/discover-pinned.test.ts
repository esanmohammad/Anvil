/**
 * A symlinked workspace entry is discovered under its link name but
 * read through its real directory (so re-pointing the link mid-run cannot mix
 * versions), and every run writes run_pins.json (repo -> commit of the
 * directory it pinned). Real buildKB + embedChunks over temp git repos.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KnowledgeIndexer, discoverRepos } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();

function makeClone(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(dir, rel), content);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

/** Atomically re-point `link` at `target` (as a clone-version swap does). */
function repoint(link: string, target: string): void {
  const tmp = `${link}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, link);
}

describe('discoverRepos with symlinked entries', () => {
  it('names a linked repo by its entry and points its path at the real directory; plain folders are unchanged', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('plain', { 'p.ts': fn('plainFn') });
      const versions = join(f.ws, '..', 'versions');
      makeClone(join(versions, 'linked-v1'), { 'l.ts': fn('linkedFn') });
      symlinkSync(join(versions, 'linked-v1'), join(f.ws, 'linked'));
      symlinkSync(join(versions, 'does-not-exist'), join(f.ws, 'dangling'));
      mkdirSync(join(versions, 'not-git'), { recursive: true });
      symlinkSync(join(versions, 'not-git'), join(f.ws, 'notgit'));

      const found = discoverRepos(f.ws).sort((a, b) => a.name.localeCompare(b.name));
      assert.deepEqual(found.map((r) => r.name), ['linked', 'plain']);
      assert.equal(found[0].path, realpathSync(join(versions, 'linked-v1')));
      assert.equal(found[1].path, join(f.ws, 'plain'));
      assert.equal(found[0].language, found[1].language); // both TypeScript-only
    });
  });
});

describe('a run indexes the version it pinned', () => {
  it('re-pointing the link between discover and chunking leaves lastIndexedSha and the chunks on the pinned version', async (t) => {
    await withKbFixture(t, async (f) => {
      const versions = join(f.ws, '..', 'versions');
      const shaA = makeClone(join(versions, 'app-a'), { 'a.ts': fn('onlyInVersionA') });
      const shaB = makeClone(join(versions, 'app-b'), { 'b.ts': fn('onlyInVersionB') });
      assert.notEqual(shaA, shaB);
      const link = join(f.ws, 'app');
      symlinkSync(join(versions, 'app-a'), link);

      const repos = discoverRepos(f.ws);
      repoint(link, join(versions, 'app-b')); // the swap, after discover

      await new KnowledgeIndexer().indexProject(f.project, repos, f.config);

      const blobs = f.storage().blobs;
      const meta = await blobs.getJson<{ lastIndexedSha: string }>('app/index_meta.json');
      assert.equal(meta?.lastIndexedSha, shaA);
      const pins = await blobs.getJson<{ pins: Record<string, string> }>('run_pins.json');
      assert.deepEqual(pins?.pins, { app: shaA });
      const names = (await f.rows()).map((c) => c.entityName);
      assert.ok(names.includes('onlyInVersionA'), `rows: ${names.join(',')}`);
      assert.ok(!names.includes('onlyInVersionB'));
    });
  });
});

describe('run_pins.json', () => {
  it('maps every repo to the commit of the directory the run read, on a changing run, an idle run and a forced run', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('one', { 'a.ts': fn('oneFn') });
      f.repo('two', { 'b.ts': fn('twoFn') });
      const head = (r: string): string => git(join(f.ws, r), 'rev-parse', 'HEAD');
      const pins = async () => (await f.storage().blobs.getJson<{ startedAt: string; pins: Record<string, string> }>('run_pins.json'))!;
      const indexer = new KnowledgeIndexer();
      const run = (force = false) => indexer.indexProject(f.project, discoverRepos(f.ws), f.config, { force });

      await run();
      const p1 = await pins();
      assert.deepEqual(p1.pins, { one: head('one'), two: head('two') });
      assert.ok(!Number.isNaN(Date.parse(p1.startedAt)));

      f.write('two', 'b.ts', fn('twoFn') + fn('twoMore'));
      f.commit('two');
      await run(); // changed run
      assert.deepEqual((await pins()).pins, { one: head('one'), two: head('two') });

      await run(); // idle run: unchanged repos still pinned
      assert.deepEqual((await pins()).pins, { one: head('one'), two: head('two') });

      f.write('one', 'a.ts', fn('oneFn') + fn('oneMore'));
      f.commit('one');
      await run(true); // forced run takes the same pins
      assert.deepEqual((await pins()).pins, { one: head('one'), two: head('two') });
      for (const r of ['one', 'two']) {
        const meta = await f.storage().blobs.getJson<{ lastIndexedSha: string }>(`${r}/index_meta.json`);
        assert.equal(meta?.lastIndexedSha, head(r));
      }
    });
  });
});
