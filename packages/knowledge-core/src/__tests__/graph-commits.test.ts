/**
 * The commit each repo's graph is at (`repo_commits` in system_graph.sqlite).
 *
 * Pins: every writer (full rebuild, in-place update, in-memory fallback) writes
 * it inside the transaction or file that holds the graph, so an abort or
 * rollback leaves the previous commits; a file without the table reads as "no
 * commits"; and, through the real buildKB + embedChunks with the side index
 * on, the graph's commit of every repo equals the commit buildKB indexed (also
 * for repos a run skipped, and after a run that crashed before publishing: the
 * graph is then ahead of the manifest, never behind it).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  buildKBFromPath, createSystemGraphSqliteWriter, embedFromPath, openSystemGraphSqliteUpdater,
  openSystemGraphStore, ProjectGraphBuilder, readSideManifest, setSideIndexCrashHook, writeSystemGraphSqlite,
} from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const root = join(tmpdir(), `kc-gc-${randomBytes(6).toString('hex')}`);
const A = { nodes: [{ id: 'a.ts', label: 'a.ts', type: 'module', file: 'a.ts' }], links: [] };
const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const SHA3 = 'c'.repeat(40);
const dbFile = (dir: string) => join(dir, 'system_graph.sqlite');
const commitsOf = async (dir: string, repos: string[]): Promise<Record<string, string>> => {
  const store = await openSystemGraphStore(dir);
  assert.ok(store);
  try { return Object.fromEntries(store.repoCommits(repos)); } finally { store.close(); }
};

describe('graph repo_commits: store level', () => {
  before(() => mkdirSync(root, { recursive: true }));
  after(() => rmSync(root, { recursive: true, force: true }));

  it('a full rebuild writes them, and replaces what an earlier build had', async () => {
    const dir = join(root, 'writer');
    mkdirSync(dir, { recursive: true });
    for (const commits of [new Map([['a', SHA1], ['b', SHA2]]), new Map([['a', SHA3]])]) {
      const w = (await createSystemGraphSqliteWriter(dir))!;
      w.addRepoGraph('a', A);
      w.setRepoCommits(commits);
      w.finalize();
    }
    assert.deepEqual(await commitsOf(dir, ['a', 'b', 'zz']), { a: SHA3 });
  });

  it('the in-memory fallback writes them too', async () => {
    const dir = join(root, 'fallback');
    mkdirSync(dir, { recursive: true });
    const b = new ProjectGraphBuilder();
    await b.init();
    b.addRepoGraph('a', A);
    assert.ok(await writeSystemGraphSqlite(dir, b, new Map([['a', SHA1]])));
    assert.deepEqual(await commitsOf(dir, ['a']), { a: SHA1 });
  });

  it('an in-place update replaces them with its graph; an abort or a failure keeps the old ones', async () => {
    const dir = join(root, 'updater');
    mkdirSync(dir, { recursive: true });
    const w = (await createSystemGraphSqliteWriter(dir))!;
    w.addRepoGraph('a', A);
    w.addRepoGraph('b', A);
    w.setRepoCommits(new Map([['a', SHA1], ['b', SHA1]]));
    w.finalize();

    const aborted = (await openSystemGraphSqliteUpdater(dir))!;
    aborted.removeRepos(['a']);
    aborted.addRepoGraph('a', A);
    aborted.setRepoCommits(new Map([['a', SHA2], ['b', SHA1]]));
    aborted.abort();
    assert.deepEqual(await commitsOf(dir, ['a', 'b']), { a: SHA1, b: SHA1 }, 'an aborted update leaves the commits');

    const failed = (await openSystemGraphSqliteUpdater(dir))!;
    failed.setRepoCommits(new Map([['a', SHA2]]));
    assert.throws(() => failed.addRepoGraph('b', A)); // out of order: rolls everything back, setRepoCommits included
    assert.deepEqual(await commitsOf(dir, ['a', 'b']), { a: SHA1, b: SHA1 }, 'a failed update leaves the commits');

    const u = (await openSystemGraphSqliteUpdater(dir))!;
    u.removeRepos(['a']);
    u.addRepoGraph('a', A);
    u.setRepoCommits(new Map([['a', SHA2], ['b', SHA1]]));
    u.replaceCrossRepoEdges([]);
    u.finalize();
    assert.deepEqual(await commitsOf(dir, ['a', 'b']), { a: SHA2, b: SHA1 });

    const gone = (await openSystemGraphSqliteUpdater(dir))!;
    gone.removeRepos(['b']);
    gone.setRepoCommits(new Map([['a', SHA3]]));
    gone.replaceCrossRepoEdges([]);
    gone.finalize();
    assert.deepEqual(await commitsOf(dir, ['a', 'b']), { a: SHA3 }, 'a removed repo has no commit');
  });

  it('a graph file from before the table reads as having no commits, and the updater adds the table', async () => {
    const dir = join(root, 'legacy');
    mkdirSync(dir, { recursive: true });
    const w = (await createSystemGraphSqliteWriter(dir))!;
    w.addRepoGraph('a', A);
    w.finalize();
    const raw = new Database(dbFile(dir));
    raw.exec('DROP TABLE repo_commits');
    raw.close();
    assert.deepEqual(await commitsOf(dir, ['a']), {});

    const u = (await openSystemGraphSqliteUpdater(dir))!;
    assert.ok(u, 'an old file is still updatable in place');
    u.setRepoCommits(new Map([['a', SHA1]]));
    u.replaceCrossRepoEdges([]);
    u.finalize();
    assert.deepEqual(await commitsOf(dir, ['a']), { a: SHA1 });
  });
});

const head = (f: KbFixture, repo: string): string =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(f.ws, repo), encoding: 'utf8' }).trim();

async function graphCommit(f: KbFixture): Promise<Record<string, string>> {
  const store = await f.storage().graph();
  assert.ok(store, 'a graph exists');
  try { return Object.fromEntries(store.repoCommits(['a', 'b', 'c'])); } finally { store.close(); }
}

describe('graph repo_commits: through buildKB and the side index', () => {
  it('equals the buildKB commit after every run, skipped repos included, and survives a crashed run', async (t) => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    process.env.CODE_SEARCH_FOLD_WINDOW = '';
    process.env.CODE_SEARCH_SIDE_MAX_ROWS = '1000000';
    try {
      await withKbFixture(t, async (f) => {
        f.repo('a', { 'src/x.ts': fn('ax1') });
        f.repo('b', { 'src/y.ts': fn('by1') });
        const run = async (crash: string | null = null): Promise<void> => {
          await buildKBFromPath(f.project, f.ws, { config: f.config });
          setSideIndexCrashHook(crash ? (p) => { if (p === crash) throw new Error(`injected crash at ${p}`); } : null);
          try { await embedFromPath(f.project, { config: f.config }); } catch (e) { if (!crash || !String(e).includes('injected crash')) throw e; } finally { setSideIndexCrashHook(null); }
        };

        await run();
        const a1 = head(f, 'a');
        const b1 = head(f, 'b');
        assert.deepEqual(await graphCommit(f), { a: a1, b: b1 }, 'first run');
        assert.deepEqual((await readSideManifest(f.storage().blobs))!.commits, { a: a1, b: b1 });

        // Only a changes; b is skipped by buildKB and keeps its commit in the graph.
        f.write('a', 'src/x.ts', fn('ax2'));
        f.commit('a');
        const a2 = head(f, 'a');
        await run();
        assert.deepEqual(await graphCommit(f), { a: a2, b: b1 }, 'a changed, b skipped');
        assert.deepEqual((await readSideManifest(f.storage().blobs))!.commits, { a: a2, b: b1 });

        // A run that crashes before it publishes: the tables roll back, the graph does not.
        f.write('b', 'src/y.ts', fn('by2'));
        f.commit('b');
        const b2 = head(f, 'b');
        await run('before-rename');
        assert.deepEqual(await graphCommit(f), { a: a2, b: b2 }, 'the graph is at the buildKB commit after the crash');
        assert.deepEqual((await readSideManifest(f.storage().blobs))!.commits, { a: a2, b: b1 }, 'the manifest is still at the old commit (graph ahead, never behind)');
        await run();
        assert.deepEqual(await graphCommit(f), { a: a2, b: b2 }, 'recovery');
        assert.deepEqual((await readSideManifest(f.storage().blobs))!.commits, { a: a2, b: b2 });

        // A repo that goes away has no commit in the graph.
        rmSync(join(f.ws, 'b'), { recursive: true, force: true });
        await run();
        assert.deepEqual(await graphCommit(f), { a: a2 }, 'removed repo');
      });
    } finally {
      delete process.env.CODE_SEARCH_SIDE_INDEX;
      delete process.env.CODE_SEARCH_FOLD_WINDOW;
      delete process.env.CODE_SEARCH_SIDE_MAX_ROWS;
    }
  });
});
