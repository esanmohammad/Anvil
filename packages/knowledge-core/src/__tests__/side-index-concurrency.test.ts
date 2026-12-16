/**
 * Readers during writes, crashes in the
 * manifest write, a run during a fold-in, the snapshot protocol and
 * the retire run. Fresh seeds every time (printed; SIDE_SEED replays).
 *
 * The snapshot protocol cases (host swap during `retrieve()`, `snapshot-gone`)
 * drive the real HybridRetriever through `SnapshotProtocol`, the protocol
 * contract; the reference protocol below is what the search host and the
 * retriever must match.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { CodeChunk, EmbeddingProvider } from '../types.js';
import { HybridRetriever } from '../retriever.js';
import { VectorStore } from '../vector-store.js';
import type { IndexInfo, QuerySpec, TableExecutor } from '../table-executor.js';
import { RemoteExecutor, SearchHostClient, SearchUnavailableError } from '../search-host/client.js';
import { startSearchHost, type SearchHost } from '../search-host/server.js';
import type { KnowledgeConfig } from '../config.js';
import {
  CRASH_POINTS, DIMS, InjectedCrash, PROJECT, RunBusyError, chosenFactory, chunkDigest, embedText, envInt, makeBench,
  openPinnedSnapshot, referenceFactory, seedList, tempRoot, type Bench, type RepoInput, type Rng, type SideManifest, type SnapshotReader,
} from './_side-model.js';

const { name, factory } = chosenFactory();

async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}

/** One read as answers `digest:score` in rank order; `limit` widens it. */
type Query = (s: VectorStore, limit?: number) => Promise<string[]>;
const fmt = (rows: Array<{ chunk: CodeChunk; score: number }>): string[] => rows.map((r) => `${chunkDigest(r.chunk)}:${r.score.toFixed(6)}`);
const WIDE = 100_000;

/** A fixed query set drawn from the live rows of G. */
function querySet(rng: Rng, chunks: CodeChunk[]): Query[] {
  const pick = (): CodeChunk => rng.pick(chunks);
  const qs: Query[] = [];
  for (let i = 0; i < 3; i++) {
    const v = rng.chance(0.5) ? embedText(pick().contextualizedContent) : Array.from({ length: DIMS }, () => rng.next() * 2 - 1);
    qs.push(async (s, limit = 10) => fmt(await s.vectorSearch(v, { limit })));
  }
  for (let i = 0; i < 2; i++) {
    const w = (pick().content.match(/[A-Za-z]{4,}/g) ?? ['export'])[0];
    qs.push(async (s, limit = 20) => fmt(await s.fullTextSearch(w, limit)));
  }
  const c = pick();
  const p = /([A-Za-z]{3,}) ([A-Za-z]{3,})/.exec(c.content)?.[0];
  if (p) qs.push(async (s, limit = 20) => fmt(await s.phraseSearch(p, limit)));
  if (c.entityName) qs.push(async (s, limit = 20) => fmt(await s.searchByEntityName([c.entityName!], limit)));
  const ids = Array.from({ length: 5 }, () => pick().id);
  qs.push(async (s) => (await s.getByIds(ids)).map((x) => `${chunkDigest(x)}:1.000000`).sort());
  return qs;
}

/** `actual` equals the reference answer up to the order and choice among
 *  equal scores: the same score sequence; every score group but the last
 *  holds exactly the reference's rows of that score; the last (where the
 *  limit cuts a tie) holds only rows the reference has at that score. Lance
 *  breaks ties at the cut-off in no fixed order, even on one pinned version. */
function assertSameUpToTies(actual: string[], wide: string[], message: string): void {
  const score = (x: string): string => x.slice(x.lastIndexOf(':') + 1);
  const digest = (x: string): string => x.slice(0, x.lastIndexOf(':'));
  assert.deepEqual(actual.map(score), wide.slice(0, actual.length).map(score), `${message} (scores)`);
  const groups = new Map<string, Set<string>>();
  for (const x of wide) (groups.get(score(x)) ?? groups.set(score(x), new Set()).get(score(x))!).add(digest(x));
  const mine = new Map<string, string[]>();
  for (const x of actual) (mine.get(score(x)) ?? mine.set(score(x), []).get(score(x))!).push(digest(x));
  const last = actual.length > 0 ? score(actual[actual.length - 1]) : undefined;
  const cut = actual.length < wide.length;
  for (const [sc, ds] of mine) {
    const ref = groups.get(sc)!;
    if (sc === last && cut) {
      for (const d of ds) assert.ok(ref.has(d), `${message}: row ${d.slice(0, 12)} at score ${sc} is not one of the reference's`);
    } else {
      assert.deepEqual([...ds].sort(), [...ref].sort(), `${message} (rows at score ${sc})`);
    }
  }
}

interface Seen { manifest: SideManifest; answers: string[][] }

/** Readers in a loop while `during` runs; each answer tagged with its generation. */
async function readerLoop(bench: Bench, qs: Query[], during: Promise<unknown>): Promise<Seen[]> {
  let done = false;
  during.then(() => { done = true; }, () => { done = true; });
  const seen: Seen[] = [];
  do {
    const r = await bench.system.openReader();
    try { seen.push({ manifest: r.manifest, answers: await Promise.all(qs.map((q) => q(r.store))) }); } finally { await r.close(); }
  } while (!done);
  return seen;
}

/** Every answer equals the reference answer of its generation, and holds only rows of T. */
async function checkSeen(bench: Bench, qs: Query[], seen: Seen[], label: string): Promise<void> {
  let last = 0;
  for (const s of seen) {
    assert.ok(s.manifest.generation >= last, `${label}: a reader went back from G${last} to G${s.manifest.generation}`);
    last = s.manifest.generation;
    const ref = await openPinnedSnapshot(bench.system.lanceDir, s.manifest);
    try {
      const wide = await Promise.all(qs.map((q) => q(ref.store, WIDE)));
      s.answers.forEach((a, i) => assertSameUpToTies(a, wide[i], `${label}: answer ${i} differs from the reference answer of G${s.manifest.generation}`));
    } finally { await ref.close(); }
    const exp = await bench.expectedOf(s.manifest);
    for (const a of s.answers) for (const x of a) {
      assert.ok(exp.counts.has(x.slice(0, x.lastIndexOf(':'))), `${label}: an answer of G${s.manifest.generation} holds a row not in T(G)`);
    }
  }
}

describe(`side index: concurrency (system ${name})`, () => {
  it('a reader in a loop during a side run, a fold-in and a crash: every answer equals the reference answer of its generation', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const seeds = seedList(envInt('SIDE_CONCURRENCY_SEEDS', 20), 'concurrency readers');
    let reads = 0; let changed = 0;
    for (const seed of seeds) {
      const bench = await makeBench(seed, factory, 0, 'c');
      try {
        await bench.system.init(await bench.inputs());
        const scenarios: Array<{ label: string; fold?: 'normal' | 'heavy'; crash?: boolean }> = [
          { label: 'side run' }, { label: 'side run' }, { label: 'fold-in', fold: bench.rng.chance(0.5) ? 'normal' : 'heavy' }, { label: 'crash', crash: true },
        ];
        for (const sc of scenarios) {
          for (let i = bench.rng.range(2, 6); i > 0; i--) bench.world.edit();
          const repos = await bench.inputs();
          const g = (await bench.system.readManifest())!;
          const qs = querySet(bench.rng, (await bench.expectedOf(g)).chunks);
          const crashAt = sc.crash ? bench.rng.pick(CRASH_POINTS) : undefined;
          const run = bench.system.run({ repos, fold: sc.fold, crashAt });
          const seen = await readerLoop(bench, qs, run);
          try { await run; } catch (err) { if (!(err instanceof InjectedCrash)) throw err; }
          const after = await bench.system.openReader();
          seen.push({ manifest: after.manifest, answers: await Promise.all(qs.map((q) => q(after.store))) });
          await after.close();
          await checkSeen(bench, qs, seen, `seed ${seed} ${sc.label}${crashAt ? ` at ${crashAt}` : ''}`);
          reads += seen.length;
          changed += new Set(seen.map((s) => s.manifest.generation)).size > 1 ? 1 : 0;
        }
        // After the crash, the next run converges.
        await bench.system.run({ repos: await bench.inputs() });
      } catch (err) {
        throw new Error(`seed ${seed} (replay: SIDE_SEED=${seed}): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        await bench.dispose();
      }
    }
    console.error(`[concurrency] ${reads} reader rounds, ${changed} scenarios saw a generation change`);
  });

  it('crash during the manifest write (temp file present, no rename): readers stay on G, the next run deletes the temp and proceeds', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    for (const point of ['after-temp-manifest', 'before-rename'] as const) {
      const [seed] = seedList(1, `concurrency ${point}`);
      const bench = await makeBench(seed, factory, 0, 'm');
      try {
        await bench.system.init(await bench.inputs());
        const g = (await bench.system.readManifest())!;
        bench.world.edit(); bench.world.edit();
        bench.world.addRepo();
        await assert.rejects(bench.system.run({ repos: await bench.inputs(), crashAt: point }), InjectedCrash);
        assert.ok(existsSync(`${bench.system.manifestPath}.tmp`), `${point}: no temp manifest left by the crash`);
        assert.deepEqual(await bench.system.readManifest(), g, `${point}: the published manifest changed`);
        const r = await bench.system.openReader();
        try {
          assert.equal(r.generation, g.generation);
          const all = await r.executor.run({ kind: 'scan', where: 'id IS NOT NULL', select: ['id', 'filePath', 'repoName', 'project', 'startLine', 'endLine', 'content', 'contextPrefix', 'contextualizedContent', 'language', 'entityType', 'entityName', 'parentEntity', 'tokens'] });
          assert.equal(all.length, (await bench.expectedOf(g)).size, `${point}: readers do not see exactly G`);
        } finally { await r.close(); }
        const res = await bench.system.run({ repos: await bench.inputs() });
        assert.ok(res.published, `${point}: the next run did not publish`);
        assert.ok(!existsSync(`${bench.system.manifestPath}.tmp`), `${point}: the next run left the temp manifest`);
        assert.equal((await bench.system.readManifest())!.generation, g.generation + 1);
      } finally {
        await bench.dispose();
      }
    }
  });

  it('a run requested during a fold-in gets 409, and the scheduler\'s dirty flag survives', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const [seed] = seedList(1, 'concurrency 409');
    const bench = await makeBench(seed, factory, 0, 'b');
    try {
      await bench.system.init(await bench.inputs());
      bench.world.addRepo();
      await bench.system.run({ repos: await bench.inputs() }); // side rows > 0
      // The scheduler: a merge sets dirty; a tick that cannot start a run keeps it.
      const scheduler = { dirty: false };
      const tick = async (repos: RepoInput[]): Promise<void> => {
        if (!scheduler.dirty) return;
        scheduler.dirty = false;
        try { await bench.system.run({ repos }); } catch (err) {
          scheduler.dirty = true;
          if (!(err instanceof RunBusyError)) throw err;
        }
      };
      const before = await bench.inputs();
      bench.world.edit();
      const merged = await bench.inputs(); // the merge, committed while the fold-in runs
      const fold = bench.system.run({ repos: before, fold: 'normal' });
      scheduler.dirty = true;
      await assert.rejects(bench.system.run({ repos: merged }), RunBusyError);
      await tick(merged);
      assert.equal(scheduler.dirty, true, 'dirty was lost when the run was refused');
      await fold;
      await tick(merged);
      assert.equal(scheduler.dirty, false);
      const g = (await bench.system.readManifest())!;
      assert.deepEqual(g.commits, Object.fromEntries(bench.commits.heads), 'the next run did not take the merge');
    } finally {
      await bench.dispose();
    }
  });

  it('flag turned off with a manifest present: the retire run; flag-off answers equal a fresh flag-off index of the same chunk files', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const [seed] = seedList(1, 'concurrency retire');
    const bench = await makeBench(seed, factory, 0, 'r');
    const freshRoot = tempRoot('fresh');
    try {
      await bench.system.init(await bench.inputs());
      for (let run = 0; run < 3; run++) {
        for (let i = 0; i < 4; i++) bench.world.edit();
        await bench.system.run({ repos: await bench.inputs() });
      }
      const repos = await bench.inputs();
      assert.ok((await bench.system.readManifest())!.side.rows > 0, 'fixture: the side should hold rows before retiring');
      await bench.system.retire(repos);
      assert.equal(await bench.system.readManifest(), null, 'the manifest survived the retire run');
      // The fresh flag-off index of the same chunk files.
      const fresh = await referenceFactory({ root: freshRoot, mutant: 0, rng: bench.rng });
      await fresh.init(repos);
      const a = new VectorStore(bench.system.lanceDir); await a.init();
      const b = new VectorStore(fresh.lanceDir); await b.init();
      const allIds = repos.flatMap((r) => r.chunks.map((c) => c.id));
      const digests = async (s: VectorStore): Promise<string[]> => (await s.getByIds(allIds)).map(chunkDigest).sort();
      assert.deepEqual(await digests(a), await digests(b), 'flag-off rows differ from a fresh index');
      const chunks = repos.flatMap((r) => r.chunks);
      for (let i = 0; i < 10; i++) {
        const v = embedText(bench.rng.pick(chunks).contextualizedContent);
        // nprobes (150) ≥ partitions: exact on both tables.
        assertSameUpToTies(fmt(await a.vectorSearch(v, { limit: 10 })), fmt(await b.vectorSearch(v, { limit: WIDE })), 'vector answers differ');
        const w = (bench.rng.pick(chunks).content.match(/[A-Za-z]{4,}/g) ?? ['export'])[0];
        // A limit above every match count: the result set is fixed whatever BM25 statistics say.
        const set = async (s: VectorStore): Promise<string[]> => (await s.fullTextSearch(w, 100_000)).map((r) => chunkDigest(r.chunk)).sort();
        assert.deepEqual(await set(a), await set(b), `term "${w}" matches differ`);
      }
    } finally {
      rmSync(freshRoot, { recursive: true, force: true });
      await bench.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The snapshot protocol (host side and retriever side)
// ---------------------------------------------------------------------------

/** The host's `{ok:false, retryable:true, error:'snapshot-gone'}`, as the worker
 *  sees it: a SearchUnavailableError, which VectorStore never turns into "no rows". */
class SnapshotGone extends SearchUnavailableError {
  readonly retryable = true;
  constructor(readonly generation: number) { super(`snapshot-gone G${generation}`); }
}

/** The search host's snapshot map: current + previous; older ones dropped on a newer swap. */
class ReferenceHost {
  private readonly snaps = new Map<number, SnapshotReader>();
  current = 0;
  swap(r: SnapshotReader): void {
    this.snaps.set(r.generation, r);
    const prev = this.current;
    this.current = r.generation;
    for (const g of [...this.snaps.keys()]) if (g !== this.current && g !== prev) { void this.snaps.get(g)!.close(); this.snaps.delete(g); }
  }
  async run(generation: number, spec: QuerySpec): Promise<any[]> {
    const s = this.snaps.get(generation);
    if (!s) throw new SnapshotGone(generation);
    return s.executor.run(spec);
  }
  get(generation: number): SnapshotReader | undefined { return this.snaps.get(generation); }
  async close(): Promise<void> { for (const s of this.snaps.values()) await s.close(); }
}

/** A worker's executor: every spec carries the generation the retriever was built on. */
class BoundExecutor implements TableExecutor {
  constructor(private readonly host: ReferenceHost, readonly generation: number, private readonly spy: (g: number, spec: QuerySpec) => Promise<void>) {}
  async run(spec: QuerySpec): Promise<any[]> { await this.spy(this.generation, spec); return this.host.run(this.generation, spec); }
  async runArrow(): Promise<Uint8Array> { throw new Error('unused'); }
  async listIndices(): Promise<IndexInfo[]> {
    const s = this.host.get(this.generation);
    if (!s) throw new SnapshotGone(this.generation);
    return s.executor.listIndices();
  }
  async countRows(): Promise<number> { return 0; }
}

const stubEmbedder: EmbeddingProvider = {
  name: 'stub', dimensions: DIMS,
  embed: async (texts) => texts.map(embedText),
  embedSingle: async (text) => embedText(text),
} as EmbeddingProvider;

/** The worker side of the snapshot protocol: one retriever per generation; `snapshot-gone`
 *  rebuilds on the current generation and runs the whole retrieve() again,
 *  once; a second one is "search temporarily unavailable". */
async function retrieveWithSnapshots(
  host: ReferenceHost, query: string, spy: (g: number, spec: QuerySpec) => Promise<void>, onBuild: (g: number) => void,
): Promise<unknown> {
  const attempt = (): Promise<unknown> => {
    onBuild(host.current);
    const store = VectorStore.withExecutor(new BoundExecutor(host, host.current, spy));
    const r = new HybridRetriever(store, stubEmbedder, null, { maxChunks: 10, maxTokens: 100_000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 } });
    return r.retrieve(query, { mode: 'vector+bm25' as any });
  };
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof SnapshotGone)) throw err;
    try { return await attempt(); } catch (err2) {
      if (err2 instanceof SnapshotGone) throw new SearchUnavailableError('snapshot-gone twice');
      throw err2;
    }
  }
}

describe('side index: snapshot protocol', () => {
  async function hostBench(seed: number): Promise<{ bench: Bench; host: ReferenceHost; publish: () => Promise<void> }> {
    const bench = await makeBench(seed, referenceFactory, 0, 'p');
    await bench.system.init(await bench.inputs());
    const host = new ReferenceHost();
    host.swap(await bench.system.openReader());
    const publish = async (): Promise<void> => {
      bench.world.addRepo();
      await bench.system.run({ repos: await bench.inputs() });
      host.swap(await bench.system.openReader());
    };
    return { bench, host, publish };
  }

  it('host swap during a retrieve(): every spec of the call carries one generation', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const [seed] = seedList(1, 'concurrency swap');
    const { bench, host, publish } = await hostBench(seed);
    try {
      const calls: Array<{ g: number; kind: string }> = [];
      let swapped = false;
      const spy = async (g: number, spec: QuerySpec): Promise<void> => {
        calls.push({ g, kind: spec.kind });
        if (!swapped) { swapped = true; await publish(); } // one swap mid-call: the previous snapshot stays
      };
      const g0 = host.current;
      await retrieveWithSnapshots(host, 'alpha bravo', spy, () => {});
      assert.ok(calls.length >= 2, 'retrieve() issued fewer than two specs');
      assert.ok(host.current > g0, 'no swap happened during the call');
      assert.deepEqual([...new Set(calls.map((c) => c.g))], [g0], 'specs of one retrieve() carried different generations');
    } finally {
      await host.close(); await bench.dispose();
    }
  });

  it('snapshot-gone causes exactly one rebuild and retry; a second one gives "search temporarily unavailable"', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    const [seed] = seedList(1, 'concurrency gone');
    const { bench, host, publish } = await hostBench(seed);
    try {
      // Two swaps before the first spec of the call: its generation is dropped.
      let builds: number[] = [];
      let attempt = 0;
      const spyOnce = async (g: number): Promise<void> => {
        if (attempt === 0 && g === builds[0]) { attempt = 1; await publish(); await publish(); }
      };
      await retrieveWithSnapshots(host, 'alpha bravo', spyOnce, (g) => builds.push(g));
      assert.equal(builds.length, 2, `expected exactly one rebuild, saw ${builds.length - 1}`);
      assert.equal(builds[1], host.current, 'the rebuild is not on the current generation');

      // Every attempt loses its snapshot: the second loss is "search temporarily unavailable".
      builds = [];
      const spyAlways = async (g: number): Promise<void> => {
        if (host.get(g) && g === host.current) { await publish(); await publish(); }
      };
      await assert.rejects(retrieveWithSnapshots(host, 'alpha bravo', spyAlways, (g) => builds.push(g)),
        (err: unknown) => err instanceof SearchUnavailableError && !(err instanceof SnapshotGone));
      assert.equal(builds.length, 2, 'more than one retry');
    } finally {
      await host.close(); await bench.dispose();
    }
  });

  it('host restart during the warm-up of a fold-in generation: the new host opens the current manifest and warms it before serving', async (t) => {
    if (!(await lanceAvailable())) { t.skip('lancedb native binding unavailable'); return; }
    if (name !== 'indexer') { t.skip('needs the real search host over the indexer system'); return; }
    const [seed] = seedList(1, 'concurrency host restart');
    const bench = await makeBench(seed, factory, 0, 'h');
    const sock = join(tmpdir(), `kc-si-t3-${randomBytes(4).toString('hex')}.sock`);
    const hosts: SearchHost[] = [];
    const logs: string[] = [];
    const clients: SearchHostClient[] = [];
    const flag = process.env.CODE_SEARCH_SIDE_INDEX;
    process.env.CODE_SEARCH_SIDE_INDEX = '1'; // the host reads manifests only with the flag on
    try {
      await bench.system.init(await bench.inputs());
      const config = bench.system.hostConfig as KnowledgeConfig;
      // Host A serves G0; a fold-in publishes a new generation and A starts warming it.
      const a = await startSearchHost({ socketPath: `${sock}.a`, config, pollMs: 0, swapWarmup: { enabled: false }, log: () => {} });
      hosts.push(a);
      const clientA = new SearchHostClient(a.socketPath); clients.push(clientA);
      await clientA.request({ op: 'snapshot', project: PROJECT });
      for (let i = 0; i < 4; i++) bench.world.edit();
      await bench.system.run({ repos: await bench.inputs() });
      bench.world.edit();
      const folded = await bench.system.run({ repos: await bench.inputs(), fold: 'normal' });
      assert.ok(folded.published);
      const g = (await bench.system.readManifest())!;
      // The restart: A is killed while it is still picking the fold-in generation up.
      const refreshing = a.refresh(PROJECT).catch(() => {});
      await a.close();
      await refreshing;
      // Host B opens the current manifest and warms it before it serves that table.
      const b = await startSearchHost({ socketPath: `${sock}.b`, config, pollMs: 0, swapWarmup: { enabled: false }, log: (l) => logs.push(l) });
      hosts.push(b);
      const clientB = new SearchHostClient(b.socketPath); clients.push(clientB);
      const info = (await clientB.request({ op: 'snapshot', project: PROJECT })).header.result as { generation: number; commits: Record<string, string> };
      assert.equal(info.generation, g.generation, 'the new host opened a generation other than the current manifest');
      assert.deepEqual(info.commits, g.commits);
      const warmed = logs.findIndex((l) => l.includes(`warmed generation ${g.generation}`));
      const opened = logs.findIndex((l) => l.includes(`opened "${PROJECT}" at generation ${g.generation}`));
      assert.ok(warmed >= 0 && opened >= 0 && warmed < opened, `warm-up must come before serving:\n${logs.join('\n')}`);
      const rows = await new RemoteExecutor(clientB, PROJECT, g.generation).run({ kind: 'scan', where: 'id IS NOT NULL', select: ['id'] });
      assert.equal(rows.length, (await bench.expectedOf(g)).size, 'the new host does not answer exactly G');
    } finally {
      for (const c of clients) c.close();
      for (const h of hosts) await h.close().catch(() => {});
      if (flag === undefined) delete process.env.CODE_SEARCH_SIDE_INDEX; else process.env.CODE_SEARCH_SIDE_INDEX = flag;
      await bench.dispose();
    }
  });
});

