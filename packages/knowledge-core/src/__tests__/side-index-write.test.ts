/**
 * Side index write path (CODE_SEARCH_SIDE_INDEX=1): the author's own checks
 * of the write path, separate from the independent harness (side-index-property etc.).
 *
 * Real buildKB + embedChunks over temp git repos with a local embedding stub
 * and real LanceDB tables. After every run the published manifest G must pin
 * exactly the rows of the chunk files the run read (or, after a crash before
 * the publish, the previous snapshot's): the multiset of row digests over the
 * pinned main and side versions equals the chunk files', and no id is live in
 * both tables. Digests here are computed independently of side-index/digest.ts.
 * Seeds are printed; replay one with SIDE_SEED=<n>.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHUNK_COLUMNS, SIDE_CRASH_POINTS, buildKBFromPath, embedFromPath,
  openSnapshotTables, readSideManifest, setSideIndexCrashHook, VectorStore,
} from '@esankhan3/anvil-knowledge-core';
import { indexedRepoNames, iterateRepoChunks } from '../repo-chunks.js';
import { resolveVectorTarget } from '../storage/resolve.js';
import type { CodeChunk, SideCrashPoint, SideManifest } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const canon = (v: unknown): unknown => (v == null ? null : typeof v === 'string' ? Buffer.from(v, 'utf8').toString('utf8') : v);
const digestOf = (rec: Record<string, unknown>): string =>
  createHash('sha256').update(JSON.stringify(CHUNK_COLUMNS.map((c) => canon(rec[c])))).digest('hex');
/** The digest of the row a chunk must be stored as (entityName/parentEntity are stored as ''). */
const chunkKey = (c: CodeChunk): string =>
  `${c.id} ${digestOf({ ...c, entityName: c.entityName ?? '', parentEntity: c.parentEntity ?? '' } as unknown as Record<string, unknown>)}`;

type Multiset = Map<string, number>;
const add = (m: Multiset, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1); };
function diff(a: Multiset, b: Multiset): string[] {
  const out: string[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) if ((a.get(k) ?? 0) !== (b.get(k) ?? 0)) out.push(`${k}: ${a.get(k) ?? 0} vs ${b.get(k) ?? 0}`);
  return out;
}

/** T: the chunk files of every indexed repo, minus the manifest's blocked ids. */
async function chunkFileRows(f: KbFixture, blocked: Record<string, string[]> = {}): Promise<Multiset> {
  const blobs = f.storage().blobs;
  const out: Multiset = new Map();
  const skip = new Set(Object.values(blocked).flat());
  for await (const c of iterateRepoChunks(blobs, await indexedRepoNames(blobs))) if (!skip.has(c.id)) add(out, chunkKey(c));
  return out;
}

async function stores(f: KbFixture): Promise<{ main: VectorStore; side: VectorStore }> {
  const t = resolveVectorTarget(f.project, f.config);
  const main = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig);
  const side = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig, { tableName: 'chunks_side' });
  await main.init();
  await side.init();
  return { main, side };
}

/** R(G): the live rows of the pinned main and side versions; throws if an id is live in both. */
async function snapshotRows(f: KbFixture, g: SideManifest): Promise<Multiset> {
  const { main, side } = await stores(f);
  const snap = await openSnapshotTables(main, side, g);
  const cols = [...CHUNK_COLUMNS];
  const m = await snap.main.query().select(cols).toArray();
  const s = await snap.side.query().select(cols).toArray();
  const mainIds = new Set(m.map((r: any) => r.id));
  const both = s.filter((r: any) => mainIds.has(r.id)).map((r: any) => r.id);
  assert.deepEqual(both, [], 'no id is live in both tables');
  const out: Multiset = new Map();
  for (const r of [...m, ...s]) add(out, `${r.id} ${digestOf(r)}`);
  // Deleted rows never come back through a vector query either.
  if (m.length + s.length > 0) {
    const probe = Array.from({ length: 8 }, (_, i) => (i + 1) / 10);
    for (const t of [snap.main, snap.side]) {
      for (const r of await t.search(probe).limit(50).select(cols).toArray()) {
        assert.ok(out.has(`${r.id} ${digestOf(r)}`), `vector result ${r.id} is a live row`);
      }
    }
  }
  return out;
}

const manifest = async (f: KbFixture): Promise<SideManifest | null> => readSideManifest(f.storage().blobs);

let seedState = 1;
const rnd = (): number => {
  seedState = (seedState + 0x6d2b79f5) | 0;
  let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];

function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return body().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/** One index run: buildKB, then the embed step (crashing at `crash` if given).
 *  Checks the published snapshot afterwards; returns whether it published. */
async function run(f: KbFixture, expectPrev: Map<number, Multiset>, crash: SideCrashPoint | null, label: string): Promise<boolean> {
  const before = await manifest(f);
  await buildKBFromPath(f.project, f.ws, { config: f.config });
  const tNow = await chunkFileRows(f);
  setSideIndexCrashHook(crash ? (p) => { if (p === crash) throw new Error(`injected crash at ${p}`); } : null);
  let crashed = false;
  const logs: string[] = [];
  try {
    await embedFromPath(f.project, { config: f.config, onProgress: (l) => logs.push(l) });
  } catch (err) {
    if (!crash || !String(err).includes('injected crash')) {
      console.log(logs.join('\n'));
      throw err;
    }
    crashed = true;
  } finally {
    setSideIndexCrashHook(null);
  }
  const g = await manifest(f);
  assert.ok(g || crashed, `${label}: a manifest exists after a run that did not crash`);
  if (process.env.SIDE_VERBOSE) console.log(`${label}${crashed ? ' (crashed)' : ''}\n  ${logs.filter((l) => l.startsWith('side index')).join('\n  ')}`);
  if (!g) return false;
  const published = !before || g.generation !== before.generation;
  if (!crashed) assert.ok(published || diff(tNow, expectPrev.get(g.generation)!).length === 0, `${label}: a run with changes published`);
  const want = published ? await chunkFileRows(f, g.blocked) : expectPrev.get(g.generation)!;
  const d = diff(await snapshotRows(f, g), want);
  assert.deepEqual(d.slice(0, 10), [], `${label}: R(G${g.generation}) = T(G${g.generation}) (${d.length} differences)`);
  expectPrev.set(g.generation, want);
  return published;
}

interface World {
  repos: Map<string, Map<string, string[]>>; // repo → path → text history (last = current)
  n: number;
}

function newRepo(f: KbFixture, w: World): void {
  const name = `r${w.n++}`;
  const files = new Map<string, string[]>();
  const content: Record<string, string> = {};
  for (let i = 0; i < 2; i++) {
    const text = fn(`${name}f${i}a`) + fn(`${name}f${i}b`);
    content[`src/f${i}.ts`] = text;
    files.set(`src/f${i}.ts`, [text]);
  }
  f.repo(name, content);
  w.repos.set(name, files);
}

/** One random change to the workspace (committed). */
function mutate(f: KbFixture, w: World): string {
  const names = [...w.repos.keys()];
  const op = names.length === 0 ? 'add-repo' : pick(['add', 'modify', 'modify', 'modify', 'delete', 'rename', 'revert', 'add-repo', 'delete-repo', 'rename-repo']);
  if (op === 'add-repo') { newRepo(f, w); return op; }
  const repo = pick(names);
  const files = w.repos.get(repo)!;
  const paths = [...files.keys()];
  if (op === 'delete-repo') {
    if (w.repos.size <= 1) return 'noop';
    rmSync(join(f.ws, repo), { recursive: true, force: true });
    w.repos.delete(repo);
    return op;
  }
  if (op === 'rename-repo') {
    const to = `r${w.n++}`;
    renameSync(join(f.ws, repo), join(f.ws, to));
    w.repos.delete(repo);
    w.repos.set(to, files);
    return op;
  }
  if (op === 'add' || paths.length === 0) {
    const p = `src/n${w.n++}.ts`;
    const text = fn(`${repo}x${w.n}`) + fn(`${repo}y${w.n}`);
    f.write(repo, p, text);
    files.set(p, [text]);
  } else {
    const p = pick(paths);
    const hist = files.get(p)!;
    if (op === 'delete') {
      if (paths.length <= 1) return 'noop';
      rmSync(join(f.ws, repo, p));
      files.delete(p);
    } else if (op === 'rename') {
      const to = `src/m${w.n++}.ts`;
      f.git(repo, 'mv', p, to);
      files.delete(p);
      files.set(to, hist);
    } else if (op === 'revert' && hist.length > 1) {
      const text = hist[Math.floor(rnd() * (hist.length - 1))];
      f.write(repo, p, text);
      hist.push(text);
    } else {
      // Modify: change a function's body, or add or drop one (top, middle, bottom).
      const parts = hist[hist.length - 1].split(/\n\n(?=export)/).filter(Boolean).map((s) => s.replace(/\n*$/, '\n\n'));
      const k = Math.floor(rnd() * parts.length);
      const r = rnd();
      if (r < 0.4) parts[k] = fn(`${repo}m${w.n++}`);
      else if (r < 0.7) parts.splice(k, 0, fn(`${repo}i${w.n++}`));
      else if (parts.length > 1) parts.splice(k, 1);
      else parts.push(fn(`${repo}p${w.n++}`));
      const text = parts.join('');
      f.write(repo, p, text);
      hist.push(text);
    }
  }
  if (existsSync(join(f.ws, repo))) f.commit(repo, op);
  return op;
}

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };

describe('side index write path', () => {
  it('random histories with fold-ins and crashes keep R(G) = T(G) for every published G', async (t) => {
    const seeds = process.env.SIDE_SEED ? [Number(process.env.SIDE_SEED)] : [11, 12, 13, 14];
    for (const seed of seeds) {
      seedState = seed;
      console.log(`side-index-write seed ${seed}`);
      await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
        const w: World = { repos: new Map(), n: 0 };
        for (let i = 0; i < 3; i++) newRepo(f, w);
        const prev = new Map<number, Multiset>();
        assert.ok(await run(f, prev, null, `seed ${seed} bootstrap`));
        const first = (await manifest(f))!;
        assert.equal(first.generation, 1);
        let captured: { g: SideManifest; rows: Multiset } | null = null;
        let crashes = 0;
        for (let step = 0; step < 18; step++) {
          const ops = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => mutate(f, w));
          const crash = rnd() < 0.35 ? pick([...SIDE_CRASH_POINTS]) : null;
          const foldNow = rnd() < 0.3;
          const label = `seed ${seed} step ${step} [${ops.join(',')}]${foldNow ? ' fold' : ''}${crash ? ` crash@${crash}` : ''}`;
          await withEnv(foldNow ? { CODE_SEARCH_SIDE_MAX_ROWS: '1' } : {}, () => run(f, prev, crash, label));
          if (crash) {
            crashes++;
            await run(f, prev, null, `${label} (recovery)`);
          }
          // A captured older snapshot still reads exactly its own rows.
          if (captured) {
            const d = diff(await snapshotRows(f, captured.g), captured.rows);
            assert.deepEqual(d.slice(0, 5), [], `${label}: captured G${captured.g.generation} unchanged`);
          }
          const g = (await manifest(f))!;
          if (rnd() < 0.3) captured = { g, rows: prev.get(g.generation)! };
        }
        // Converges: one more run with no change publishes nothing.
        const g = (await manifest(f))!;
        assert.ok(g.foldEpoch > 0 && crashes > 0, `the history folded (${g.foldEpoch}) and crashed (${crashes})`);
        await run(f, prev, null, `seed ${seed} final no-op`);
        assert.equal((await manifest(f))!.generation, g.generation, 'a run with nothing changed publishes nothing');
      }));
    }
  });

  it('a fold-in moves the side into main and keeps every row', async (t) => {
    seedState = 99;
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const w: World = { repos: new Map(), n: 0 };
      for (let i = 0; i < 2; i++) newRepo(f, w);
      const prev = new Map<number, Multiset>();
      await run(f, prev, null, 'bootstrap');
      for (let i = 0; i < 3; i++) { mutate(f, w); await run(f, prev, null, `side run ${i}`); }
      const before = (await manifest(f))!;
      const repo = [...w.repos.keys()][0];
      f.write(repo, 'src/extra.ts', fn('extraFold'));
      f.commit(repo);
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => run(f, prev, null, 'fold'));
      const after = (await manifest(f))!;
      assert.equal(after.foldEpoch, before.foldEpoch + 1);
      assert.ok(after.lastFoldAt);
      // The fold moved the old side rows into main; the run's own change went to the side.
      assert.ok(after.side.rows >= 1 && after.side.rows <= 3, `side holds only this run's adds (${after.side.rows})`);
      assert.equal(after.prev?.main.version, before.main.version);
      assert.ok(!existsSync(join(f.storage().basePath, 'side_fold_attempt.json')), 'the fold attempt record is removed on publish');
    }));
  });

  it('flag off with a manifest retires the side index; the flag-off index then equals the chunk files', async (t) => {
    seedState = 7;
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const w: World = { repos: new Map(), n: 0 };
      for (let i = 0; i < 2; i++) newRepo(f, w);
      const prev = new Map<number, Multiset>();
      await run(f, prev, null, 'bootstrap');
      for (let i = 0; i < 3; i++) { mutate(f, w); await run(f, prev, null, `side run ${i}`); }
      mutate(f, w);
      await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, async () => {
        await buildKBFromPath(f.project, f.ws, { config: f.config });
        const logs: string[] = [];
        await embedFromPath(f.project, { config: f.config, onProgress: (l) => logs.push(l) });
        assert.ok(logs.some((l) => l === 'side index retired'), logs.join('\n'));
      });
      assert.equal(await manifest(f), null);
      const { main } = await stores(f);
      const tablesLeft = await (await import('@lancedb/lancedb')).connect(resolveVectorTarget(f.project, f.config).uri).then((db) => db.tableNames());
      assert.deepEqual(tablesLeft, ['chunks']);
      const rows: Multiset = new Map();
      for (const r of await main.rawTable().query().select([...CHUNK_COLUMNS]).toArray()) add(rows, `${r.id} ${digestOf(r)}`);
      assert.deepEqual(diff(rows, await chunkFileRows(f)).slice(0, 10), []);
    }));
  });

  it('each deliberate bug (SIDE_TEST_MUTANT 1-5) is caught', async (t) => {
    // Every mutant must make some check fail: a run that fails, or R(G) ≠ T(G).
    const scenarios: Record<number, (f: KbFixture, w: World, prev: Map<number, Multiset>) => Promise<void>> = {
      1: async (f, w, prev) => { modifyAll(f, w); await run(f, prev, null, 'm1'); },
      2: async (f, w, prev) => { modifyAll(f, w); await run(f, prev, null, 'm2a'); modifyAll(f, w); await run(f, prev, null, 'm2b'); },
      3: async (f, w, prev) => { modifyAll(f, w); await run(f, prev, 'after-side-add', 'm3'); },
      4: async (f, w, prev) => {
        modifyAll(f, w);
        await run(f, prev, 'after-side-add', 'm4'); // unpublished deletes left in main
      },
      5: async (f, w, prev) => {
        const [repo, files] = [...w.repos][0];
        const [p, hist] = [...files][0];
        const old = hist[0];
        const changed = fn('mutantFive');
        f.write(repo, p, changed); hist.push(changed); f.commit(repo);
        await run(f, prev, null, 'm5 change');
        f.write(repo, p, old); hist.push(old); f.commit(repo);
        await run(f, prev, null, 'm5 revert');
      },
    };
    // Each scenario passes without its mutant (control), and fails with it.
    for (const n of [1, 2, 3, 4, 5]) {
      for (const mutant of [0, n]) {
        seedState = 500 + n;
        let caught: unknown = null;
        await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
          const w: World = { repos: new Map(), n: 0 };
          for (let i = 0; i < 2; i++) newRepo(f, w);
          const prev = new Map<number, Multiset>();
          await run(f, prev, null, 'bootstrap');
          await withEnv({ SIDE_TEST_MUTANT: String(mutant) }, async () => {
            try { await scenarios[n](f, w, prev); } catch (err) { caught = err; }
          });
        }));
        if (mutant === 0) assert.equal(caught, null, `scenario ${n} passes without the mutant: ${caught}`);
        else {
          assert.ok(caught, `mutant ${n} is caught`);
          console.log(`mutant ${n} caught: ${String(caught).split('\n')[0].slice(0, 160)}`);
        }
      }
    }
  });
});

/** Modify the first file of every repo (dead main rows in each). */
function modifyAll(f: KbFixture, w: World): void {
  for (const [repo, files] of w.repos) {
    const [p, hist] = [...files][0];
    const text = fn(`${repo}mod${w.n++}`) + hist[hist.length - 1];
    f.write(repo, p, text);
    hist.push(text);
    f.commit(repo);
  }
}
