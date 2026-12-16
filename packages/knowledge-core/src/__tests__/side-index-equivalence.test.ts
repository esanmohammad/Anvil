/**
 * Ranking equivalence on a fixture. A
 * ~20k-row index from 30 seeded repos of a local clone set, the side filled by 300 seeded
 * edits; reference = a copy folded with `optimize` and no retrain.
 * 500 queries from a queries file, top 10: every vector difference is
 * explained, scan tiers are identical, text-tier metrics are printed.
 *
 * Opt-in and heavy: set SIDE_EQUIV_CLONES=<directory of git clones>
 * and SIDE_EQUIV_QUERIES=<queries.json>. The clones are only read (no git
 * command runs; GIT_NO_LAZY_FETCH=1 is set anyway).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { CodeChunk, EmbeddingProvider } from '../types.js';
import { HybridRetriever } from '../retriever.js';
import { VectorStore } from '../vector-store.js';
import {
  ChunkOracle, Commits, DIMS, World, allRows, chosenFactory, chunkDigest, connect, embedText, makeRng, openTableAt,
  rangeKey, seedList, tempRoot, type RepoInput, type Rng, type Tree,
} from './_side-model.js';

const CLONES = process.env.SIDE_EQUIV_CLONES;
const QUERIES = process.env.SIDE_EQUIV_QUERIES;
const { name, factory } = chosenFactory();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'target', '.idea', '.gradle']);

function listFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) listFiles(full, out); } else if (e.isFile()) out.push(full);
  }
  return out;
}

function shuffle<T>(rng: Rng, arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = rng.int(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** 30 seeded repos; files taken round-robin (one per repo per round, in
 *  seeded order) until ~20k chunks. */
async function fixtureTrees(rng: Rng, oracle: ChunkOracle): Promise<Map<string, Tree>> {
  const names = shuffle(rng, readdirSync(CLONES!).filter((d) => existsSync(join(CLONES!, d, '.git'))).sort()).slice(0, 30);
  const queues = new Map(names.map((repo) => [repo, shuffle(rng, listFiles(join(CLONES!, repo)))]));
  const repos = new Map<string, Tree>();
  let rows = 0;
  while (rows < 20_000 && [...queues.values()].some((q) => q.length > 0)) {
    for (const [repo, queue] of queues) {
      if (rows >= 20_000) break;
      while (queue.length > 0) {
        const file = queue.shift()!;
        if (lstatSync(file).size > 200_000) continue;
        const rel = relative(join(CLONES!, repo), file);
        const text = readFileSync(file, 'utf8');
        const n = (await oracle.fileChunks(repo, rel, text)).length;
        if (n === 0) continue;
        (repos.get(repo) ?? repos.set(repo, new Map()).get(repo)!).set(rel, text);
        rows += n;
        break;
      }
    }
  }
  return repos;
}

const stubEmbedder: EmbeddingProvider = {
  name: 'stub', dimensions: DIMS,
  embed: async (texts) => texts.map(embedText),
  embedSingle: async (text) => embedText(text),
} as EmbeddingProvider;

const overlap = (a: string[], b: string[]): number => a.filter((x) => b.includes(x)).length;

describe(`side index: ranking equivalence on fixtures (system ${name})`, () => {
  it('vector differences all explained, scan tiers identical, text-tier metrics printed', { timeout: 3_600_000 }, async (t) => {
    if (!CLONES || !QUERIES || !existsSync(CLONES) || !existsSync(QUERIES)) {
      t.skip('set SIDE_EQUIV_CLONES and SIDE_EQUIV_QUERIES to run it (heavy)');
      return;
    }
    process.env.GIT_NO_LAZY_FETCH = '1';
    const [seed] = seedList(1, 'equivalence');
    const rng = makeRng(seed);
    const root = tempRoot('equiv');
    const oracle = new ChunkOracle(root);
    try {
      const trees = await fixtureTrees(rng, oracle);
      const world = new World(rng);
      for (const [repo, tree] of trees) world.addRepo(repo, tree);
      const commits = new Commits();
      const fileCount = [...trees.values()].reduce((n, tr) => n + tr.size, 0);
      // IVF like the writer builds it (√rows partitions), probed at ~11%.
      const firstChunks = (await Promise.all([...trees].map(async ([repo, tree]) => (await Promise.all([...tree].map(([p, x]) => oracle.fileChunks(repo, p, x)))).flat()))).flat();
      const partitions = Math.max(1, Math.round(Math.sqrt(firstChunks.length)));
      const nprobes = Math.max(1, Math.round(partitions * 150 / 1373));
      const system = await factory({ root: join(root, 'sys'), mutant: 0, rng, partitions });
      const inputs = async (): Promise<RepoInput[]> => {
        await commits.sync(world, system);
        const out: RepoInput[] = [];
        for (const [repo, sha] of commits.heads) out.push({ name: repo, commit: sha, chunks: await oracle.treeChunks(repo, sha, commits.trees.get(sha)!) });
        return out;
      };
      await system.init(await inputs());
      for (let i = 1; i <= 300; i++) {
        world.edit();
        if (i % 50 === 0) await system.run({ repos: await inputs() });
      }
      const g = (await system.readManifest())!;
      console.error(`[equivalence] ${firstChunks.length} rows from ${trees.size} repos (${fileCount} files), ${partitions} partitions, nprobes ${nprobes}; side ${g.side.rows} rows, ${g.main.deletedRows} main rows deleted`);

      // Reference: a copy folded with optimize, no retrain.
      const refDir = join(root, 'ref');
      cpSync(system.lanceDir, refDir, { recursive: true });
      const db = await connect(refDir);
      const main = await openTableAt(db, 'chunks');
      if ((await main.version()) !== g.main.version) { await main.checkout(g.main.version); await main.restore(); }
      const refMain = await openTableAt(db, 'chunks');
      const sideRows = await allRows(await openTableAt(db, 'chunks_side', g.side.version));
      for (let i = 0; i < sideRows.length; i += 4096) await refMain.add(sideRows.slice(i, i + 4096));
      await refMain.optimize();
      main.close(); refMain.close(); db.close();
      const sideIds = new Set(sideRows.map((r) => String(r.id)));
      // Information only (not a gate): how many vector top-10s an optimize
      // alone (no rows added) changes on main@G, at the same nprobes.
      {
        const dir = join(root, 'opt-only');
        cpSync(system.lanceDir, dir, { recursive: true });
        const odb = await connect(dir);
        const pinned = await openTableAt(odb, 'chunks', g.main.version);
        const top = async (tbl: any, v: number[]): Promise<string> => (await tbl.search(v).select(['id', '_distance']).limit(10).nprobes(nprobes).toArray()).map((x: any) => `${x.id}:${x._distance}`).join();
        const probes = Array.from({ length: 100 }, (_, i) => embedText(`optimize probe ${seed} ${i}`));
        const before = await Promise.all(probes.map((v) => top(pinned, v)));
        const latest = await openTableAt(odb, 'chunks');
        await latest.optimize();
        const after = await openTableAt(odb, 'chunks');
        const changed = (await Promise.all(probes.map((v) => top(after, v)))).filter((x, i) => x !== before[i]).length;
        console.error(`[equivalence] optimize alone on main@G (no rows added) changes ${changed} of 100 vector top-10s at nprobes ${nprobes}`);
        pinned.close(); latest.close(); after.close(); odb.close();
      }

      const ref = new VectorStore(refDir); await ref.init();
      const merged = await system.openReader();
      const cfg = { maxChunks: 10, maxTokens: 1_000_000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 } };
      const hybrid = { merged: new HybridRetriever(merged.store, stubEmbedder, null, cfg), ref: new HybridRetriever(ref, stubEmbedder, null, cfg) };

      const all = (JSON.parse(readFileSync(QUERIES, 'utf8')).queries as Array<{ query: string }>).map((q) => q.query);
      const queries = shuffle(rng, all).slice(0, 500);
      const unexplained: string[] = []; const scanDiffs: string[] = [];
      const text: Record<string, { same: number; top1: number; overlap: number; n: number }> = {};
      const metric = (kind: string, a: string[], b: string[]): void => {
        const m = (text[kind] ??= { same: 0, top1: 0, overlap: 0, n: 0 });
        m.n++; m.same += JSON.stringify(a) === JSON.stringify(b) ? 1 : 0; m.top1 += a[0] === b[0] ? 1 : 0; m.overlap += overlap(a, b);
      };
      const ids = (rows: Array<{ chunk: CodeChunk }>): string[] => rows.map((r) => r.chunk.id);
      for (const q of queries) {
        // Vector (search_semantic): every merged-only row is a side row (or a tie at the cut) at a distance ≤ the reference's 10th.
        const v = embedText(q);
        const m = await merged.store.vectorSearch(v, { limit: 10, nprobes });
        const r = await ref.vectorSearch(v, { limit: 10, nprobes });
        const kth = r.length > 0 ? 1 / r[r.length - 1].score - 1 : Infinity;
        const rIds = new Set(ids(r));
        for (const x of m) {
          if (rIds.has(x.chunk.id)) continue;
          const d = 1 / x.score - 1;
          const tie = Math.abs(d - kth) < 1e-6;
          if (!(d <= kth + 1e-6 && (sideIds.has(x.chunk.id) || tie))) unexplained.push(`"${q}": ${x.chunk.repoName}/${x.chunk.filePath}:${x.chunk.startLine} d=${d.toFixed(5)} > ${kth.toFixed(5)} or not a side row`);
        }
        if (m.length !== r.length) unexplained.push(`"${q}": ${m.length} rows merged, ${r.length} in the reference`);
        // Text tiers (search_exact, search_code): metrics only.
        metric('fts', ids(await merged.store.fullTextSearch(q, 10)), ids(await ref.fullTextSearch(q, 10)));
        if (/\s/.test(q.trim())) metric('phrase', ids(await merged.store.phraseSearch(q, 10)), ids(await ref.phraseSearch(q, 10)));
        const hm = (await hybrid.merged.retrieve(q, { mode: 'vector+bm25' as any })).chunks.map((c) => c.chunk.id);
        const hr = (await hybrid.ref.retrieve(q, { mode: 'vector+bm25' as any })).chunks.map((c) => c.chunk.id);
        metric('hybrid', hm, hr);
        // Scan tiers: identical.
        const sorted = (xs: string[]): string[] => [...xs].sort();
        const entity = async (s: VectorStore): Promise<string[]> => sorted((await s.searchByEntityName([q], 10_000)).map((x) => chunkDigest(x.chunk)));
        if (JSON.stringify(await entity(merged.store)) !== JSON.stringify(await entity(ref))) scanDiffs.push(`searchByEntityName "${q}"`);
        const got = [...new Set([...ids(m), ...ids(r)])];
        const byIds = async (s: VectorStore): Promise<string[]> => sorted((await s.getByIds(got)).map(chunkDigest));
        if (JSON.stringify(await byIds(merged.store)) !== JSON.stringify(await byIds(ref))) scanDiffs.push(`getByIds "${q}"`);
        const files = [...m, ...r].map((x) => ({ repoName: x.chunk.repoName, filePath: x.chunk.filePath }));
        const ranges = async (s: VectorStore): Promise<string[]> => sorted((await s.fileChunkRanges(files)).map(rangeKey));
        if (JSON.stringify(await ranges(merged.store)) !== JSON.stringify(await ranges(ref))) scanDiffs.push(`fileChunkRanges "${q}"`);
        if (files.length > 0) {
          const f = files[0];
          const byFile = async (s: VectorStore): Promise<string[]> => sorted((await s.getChunksByFile(f.repoName, f.filePath)).map((x) => `${x.id}\u0000${x.content}`));
          if (JSON.stringify(await byFile(merged.store)) !== JSON.stringify(await byFile(ref))) scanDiffs.push(`getChunksByFile "${q}"`);
        }
      }
      for (const [kind, x] of Object.entries(text)) {
        console.error(`[equivalence] ${kind}: identical top 10 ${(100 * x.same / x.n).toFixed(1)}%, top-1 agreement ${(100 * x.top1 / x.n).toFixed(1)}%, mean overlap@10 ${(x.overlap / x.n).toFixed(2)} (${x.n} queries)`);
      }
      await merged.close();
      await system.close();
      console.error(`[equivalence] unexplained vector differences: ${unexplained.length}; scan-tier differences: ${scanDiffs.length}`);
      assert.deepEqual(unexplained.slice(0, 20), [], `${unexplained.length} unexplained vector differences`);
      assert.deepEqual(scanDiffs.slice(0, 20), [], `${scanDiffs.length} scan-tier differences`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
