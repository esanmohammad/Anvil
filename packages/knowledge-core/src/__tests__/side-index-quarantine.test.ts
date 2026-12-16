/**
 * Per-repo quarantine: a repo whose rows fail the
 * pre-publish check is held at its last published state while every other
 * repo publishes; too many failing repos, or a failure no repo owns, keeps
 * the all-or-nothing rule.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSideManifest, sideIndexStatus, resolveStorage, setSideIndexCrashHook } from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '@esankhan3/anvil-knowledge-core';
import { resolveVectorTarget } from '../storage/resolve.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };

function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return body().finally(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

const manifestOf = (f: KbFixture): Promise<SideManifest | null> => readSideManifest(f.storage().blobs);

async function tableProto(f: KbFixture): Promise<any> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const probe = await db.openTable('chunks');
  const proto = Object.getPrototypeOf(probe);
  probe.close(); db.close();
  return proto;
}

/** Rows the side run adds for repos in `repos` are stored with altered
 *  content (a write bug the read-back check must catch). Returns the undo. */
async function corruptSideAdds(f: KbFixture, repos: string[]): Promise<() => void> {
  const proto = await tableProto(f);
  const real = proto.add;
  const bad = new Set(repos);
  proto.add = function (this: { name: string }, data: unknown, ...rest: unknown[]) {
    if (this.name === 'chunks_side' && Array.isArray(data)) {
      data = data.map((r: Record<string, any>) => (bad.has(r.repoName) ? { ...r, content: `${r.content} /*corrupt*/` } : r));
    }
    return real.call(this, data, ...rest);
  };
  return () => { proto.add = real; };
}

/** Make Table.optimize of `table` throw (optimizeIndexes swallows it: rows left unindexed). */
async function failOptimizeOf(f: KbFixture, table: string): Promise<() => void> {
  const proto = await tableProto(f);
  const real = proto.optimize;
  proto.optimize = function (this: { name: string }, ...args: unknown[]) {
    if (this.name === table) return Promise.reject(new Error('injected optimize failure'));
    return real.apply(this, args);
  };
  return () => { proto.optimize = real; };
}

/** `id\0content` of every row of `repo` in the snapshot `m` pins, sorted. */
async function snapshotRows(f: KbFixture, m: SideManifest, repo: string): Promise<string[]> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const out: string[] = [];
  for (const [name, v] of [['chunks', m.main.version], ['chunks_side', m.side.version]] as const) {
    const tb = await db.openTable(name);
    await tb.checkout(v);
    const rows = await tb.query().where(`repoName = '${repo}'`).select(['id', 'content']).toArray();
    out.push(...rows.map((r: any) => `${r.id}\u0000${r.content}`));
    tb.close();
  }
  db.close();
  return out.sort();
}

const touch = (f: KbFixture, repo: string, name: string): void => {
  f.write(repo, `src/${name}.ts`, fn(name));
  f.commit(repo);
};

describe('side index: per-repo quarantine', () => {
  it('one bad repo among several: the others publish, it stays at its last good state, is listed, and is released once it verifies', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      for (const r of ['r0', 'r1', 'bad']) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      const g1 = (await manifestOf(f))!;
      assert.ok(!('quarantine' in g1), 'a manifest with nothing quarantined has no quarantine field');
      const s1 = await sideIndexStatus(f.project, f.config) as any;
      assert.equal(s1.quarantinedRepos, 0);
      assert.deepEqual(s1.quarantine, []);

      touch(f, 'r0', 'r0Beta');
      touch(f, 'r1', 'r1Beta');
      touch(f, 'bad', 'badBeta');
      const undo = await corruptSideAdds(f, ['bad']);
      try { await f.index(); } finally { undo(); }
      const g2 = (await manifestOf(f))!;
      assert.equal(g2.generation, g1.generation + 1, 'the good repos published');
      assert.notEqual(g2.commits.r0, g1.commits.r0);
      assert.notEqual(g2.commits.r1, g1.commits.r1);
      assert.equal(g2.commits.bad, g1.commits.bad, 'the bad repo keeps its pinned commit');
      assert.deepEqual(await snapshotRows(f, g2, 'bad'), await snapshotRows(f, g1, 'bad'), 'the bad repo keeps exactly its last published rows');
      assert.ok((await snapshotRows(f, g2, 'r0')).some((r) => r.includes('r0Beta')), 'r0\'s change is published');
      const q = g2.quarantine?.bad;
      assert.ok(q, 'the bad repo is quarantined in the manifest');
      assert.equal(q.failures, 1);
      assert.equal(q.lastGoodCommit, g1.commits.bad);
      assert.equal(q.firstFailedAt, q.lastFailedAt);
      assert.match(q.reason, /column content/);
      assert.deepEqual(Object.keys(g2.quarantine!), ['bad']);
      assert.ok(f.log().some((l) => /^WARN side index: quarantined repo bad\b/.test(l)), 'a WARN line names the quarantined repo');
      assert.match(f.log().filter((l) => l.startsWith('index run ')).pop()!, /; quarantined 1$/);
      const s2 = await sideIndexStatus(f.project, f.config) as any;
      assert.equal(s2.quarantinedRepos, 1);
      assert.equal(s2.quarantine[0].repo, 'bad');
      assert.equal(s2.quarantine[0].since, q.firstFailedAt);
      assert.ok(s2.quarantine[0].staleForSeconds >= 0);

      // The fault is gone: the next run retries the repo, publishes and releases it.
      await f.index();
      const g3 = (await manifestOf(f))!;
      assert.equal(g3.generation, g2.generation + 1);
      assert.notEqual(g3.commits.bad, g1.commits.bad, 'the released repo\'s commit is published');
      assert.ok(!('quarantine' in g3), 'nothing is quarantined any more');
      assert.ok((await snapshotRows(f, g3, 'bad')).some((r) => r.includes('badBeta')));
      assert.ok(!(await snapshotRows(f, g3, 'bad')).some((r) => r.includes('corrupt')));
      assert.ok(f.log().some((l) => /^WARN side index: released repo bad\b/.test(l)), 'the release is logged');
    }));
  });

  it('quarantine state survives a restart and counts each failed retry without a publish', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      for (const r of ['r0', 'bad']) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      touch(f, 'r0', 'r0Beta');
      touch(f, 'bad', 'badBeta');
      let undo = await corruptSideAdds(f, ['bad']);
      try { await f.index(); } finally { undo(); }
      const g2 = (await manifestOf(f))!;
      assert.equal(g2.quarantine?.bad.failures, 1);

      // A restart: everything is read again from the blob store.
      const reread = (await readSideManifest(resolveStorage(f.project, f.config).blobs))!;
      assert.deepEqual(reread.quarantine, g2.quarantine);
      undo = await corruptSideAdds(f, ['bad']);
      try { await f.index(); } finally { undo(); }
      const g3 = (await manifestOf(f))!;
      assert.equal(g3.generation, g2.generation, 'only the quarantined repo changed: nothing to publish');
      assert.equal(g3.main.version, g2.main.version);
      assert.equal(g3.side.version, g2.side.version);
      assert.equal(g3.quarantine?.bad.failures, 2);
      assert.equal(g3.quarantine?.bad.firstFailedAt, g2.quarantine?.bad.firstFailedAt);
      assert.ok(g3.quarantine!.bad.lastFailedAt >= g2.quarantine!.bad.lastFailedAt);
      assert.deepEqual(await snapshotRows(f, g3, 'bad'), await snapshotRows(f, g2, 'bad'));

      // The tables already read as pinned: the next run's start has nothing to roll back.
      const rolledBackAtStart = (): boolean => {
        const lines = f.log();
        const scopeAt = lines.findIndex((l) => /repos to update/.test(l));
        return lines.slice(0, scopeAt).some((l) => /rolled back/.test(l));
      };
      undo = await corruptSideAdds(f, ['bad']);
      try { await f.index(); } finally { undo(); }
      assert.equal(rolledBackAtStart(), false, 'no rollback after a quarantine-only run');
      assert.equal((await manifestOf(f))!.quarantine?.bad.failures, 3);

      // A crash after the side was written still heals: the next run rolls back, then publishes the fixed repo.
      setSideIndexCrashHook((p) => { if (p === 'after-side-add') throw new Error('injected crash'); });
      try { await assert.rejects(f.index(), /injected crash/); } finally { setSideIndexCrashHook(null); }
      await f.index();
      assert.equal(rolledBackAtStart(), true, 'the crashed run\'s writes are rolled back');
      const g5 = (await manifestOf(f))!;
      assert.equal(g5.generation, g3.generation + 1);
      assert.ok(!('quarantine' in g5) && !('restored' in g5));
      assert.ok((await snapshotRows(f, g5, 'bad')).some((r) => r.includes('badBeta')));
    }));
  });

  it('more repos failing than the systemic cap: nothing publishes', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const bad = ['b0', 'b1', 'b2', 'b3', 'b4', 'b5'];
      for (const r of ['r0', ...bad]) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      const g1 = (await manifestOf(f))!;
      for (const r of ['r0', ...bad]) touch(f, r, `${r}Beta`);
      const undo = await corruptSideAdds(f, bad);
      try {
        await assert.rejects(f.index(), /verification failed.*differences/);
      } finally { undo(); }
      const g = (await manifestOf(f))!;
      assert.equal(g.generation, g1.generation, 'nothing was published');
      assert.ok(!('quarantine' in g));
      assert.ok(f.log().some((l) => /^WARN side index: systemic verification failure: 6 repos newly failed \(6 in all\), more than the cap of 5/.test(l)));
    }));
  });

  it('repos already quarantined do not count toward the cap: only new failures do', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const old = ['b0', 'b1', 'b2'], fresh = ['b3', 'b4', 'b5'];
      for (const r of ['r0', ...old, ...fresh]) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      // run 1: three repos fail and are quarantined (under the cap of 5)
      for (const r of ['r0', ...old]) touch(f, r, `${r}Beta`);
      let undo = await corruptSideAdds(f, old);
      try { await f.index(); } finally { undo(); }
      assert.deepEqual(Object.keys((await manifestOf(f))!.quarantine ?? {}).sort(), old);
      // run 2: the three still fail and three new ones fail: 6 failing, but only 3 new, so no systemic stop
      for (const r of ['r0', ...old, ...fresh]) touch(f, r, `${r}Gamma`);
      undo = await corruptSideAdds(f, [...old, ...fresh]);
      try { await f.index(); } finally { undo(); }
      const g = (await manifestOf(f))!;
      assert.deepEqual(Object.keys(g.quarantine ?? {}).sort(), [...old, ...fresh]);
      assert.ok((await snapshotRows(f, g, 'r0')).some((r) => r.includes('r0Gamma')), 'the healthy repo published');
      assert.ok(!f.log().some((l) => /systemic verification failure/.test(l)));
    }));
  });

  it('a failure no repo owns (rows left unindexed): nothing publishes', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      for (const r of ['r0', 'r1']) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      const g1 = (await manifestOf(f))!;
      touch(f, 'r0', 'r0Beta');
      touch(f, 'r1', 'r1Beta');
      const undo = await failOptimizeOf(f, 'chunks_side');
      try {
        await assert.rejects(f.index(), /verification failed.*differences/);
      } finally { undo(); }
      const g = (await manifestOf(f))!;
      assert.equal(g.generation, g1.generation, 'nothing was published');
      assert.ok(!('quarantine' in g));
      assert.ok(f.log().some((l) => /^WARN side index: systemic verification failure: .*not attributable to a repo/.test(l)));
    }));
  });

  it('a fold-in folds a quarantined repo at its last good state and still verifies', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      for (const r of ['r0', 'bad']) f.repo(r, { 'src/a.ts': fn(`${r}Alpha`) });
      await f.index();
      touch(f, 'bad', 'badBeta'); // a good change: the side holds rows of bad
      await f.index();
      const g2 = (await manifestOf(f))!;
      assert.ok(g2.side.rows > 0);
      touch(f, 'r0', 'r0Gamma');
      touch(f, 'bad', 'badGamma');
      const undo = await corruptSideAdds(f, ['bad']);
      try {
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      } finally { undo(); }
      const g3 = (await manifestOf(f))!;
      assert.equal(g3.generation, g2.generation + 1, 'the fold-in published');
      assert.equal(g3.foldEpoch, g2.foldEpoch + 1);
      assert.equal(g3.commits.bad, g2.commits.bad);
      assert.ok(g3.quarantine?.bad);
      const rows = await snapshotRows(f, g3, 'bad');
      assert.deepEqual(rows, await snapshotRows(f, g2, 'bad'), 'bad is folded at its last published rows');
      assert.ok(rows.some((r) => r.includes('badBeta')) && !rows.some((r) => r.includes('badGamma')));
      assert.ok((await snapshotRows(f, g3, 'r0')).some((r) => r.includes('r0Gamma')));
    }));
  });
});
