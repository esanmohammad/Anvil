/**
 * The LanceDB
 * 0.27.2 facts the zero-stale proof uses, on a 5k-row table, dims 16,
 * IVF_FLAT 8 partitions, FTS with positions, scalar indexes.
 *
 * If "deletions as prefilter" fails, the over-fetch fallback (or another keying)
 * must be enabled and tested instead: this file only reports the fact.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { CodeChunk } from '../types.js';
import type { SideManifest } from '../side-index/manifest.js';
import { pruneVersions } from '../side-index/rollback.js';
import type { VectorStore } from '../vector-store.js';
import {
  CHUNK_COLUMNS, DIMS, allRows, buildTextAndScalarIndexes, connect, esc, lance, makeRng, openTableAt,
  rowDigest, seedList, tableRow, tempRoot, type Rng,
} from './_side-model.js';

const VOCAB = ['amber', 'basil', 'cedar', 'dune', 'ember', 'fjord', 'gale', 'heron', 'iris', 'jade', 'kestrel', 'larch', 'moss', 'nectar', 'onyx', 'pine', 'quartz', 'reed', 'sage', 'thorn'];
/** Planted in ~10% of rows each, so every phrase has hundreds of matches. */
const PHRASES = ['silver lining', 'paper trail', 'open door', 'cold start', 'blue moon', 'fast lane', 'dark matter', 'red tape', 'safe harbor', 'long tail'];

function fixtureChunk(rng: Rng, i: number): CodeChunk {
  const body = Array.from({ length: 6 }, () => rng.pick(VOCAB));
  if (rng.chance(0.5)) body.splice(rng.int(body.length), 0, rng.pick(PHRASES));
  const content = `function f${i}() { /* ${body.join(' ')} */ }`;
  const contextPrefix = `// file: src/m${i % 50}.ts`;
  return {
    id: `row-${i}`, filePath: `src/m${i % 50}.ts`, repoName: `repo-${i % 7}`, project: 'facts',
    startLine: i, endLine: i + 3, content, contextPrefix, contextualizedContent: `${contextPrefix}\n${content}`,
    language: 'typescript', entityType: 'function', entityName: `f${i}`, tokens: 12, imports: [], exports: [],
  };
}
const randomVector = (rng: Rng): number[] => Array.from({ length: DIMS }, () => rng.next() * 2 - 1);
const fixtureRow = (rng: Rng, i: number): Record<string, unknown> => tableRow(fixtureChunk(rng, i), randomVector(rng));

const ids = (rows: any[]): string[] => rows.map((r) => String(r.id));
const SELECT = [...CHUNK_COLUMNS];

/** One query of each kind the readers issue (table-executor.ts QuerySpec). */
async function runKind(table: any, kind: string, arg: any, limit: number, nprobes = 8): Promise<any[]> {
  const l = await lance();
  switch (kind) {
    case 'vector': return table.search(arg).select([...SELECT, '_distance']).limit(limit).nprobes(nprobes).toArray();
    case 'fts': return table.search(arg, 'fts', 'contextualizedContent').select([...SELECT, '_score']).limit(limit).toArray();
    case 'match': return table.query().fullTextSearch(new l.MatchQuery(arg, 'contentSplit')).select([...SELECT, '_score']).limit(limit).toArray();
    case 'phrase': return table.query().fullTextSearch(new (l as any).PhraseQuery(arg, 'contextualizedContent')).select([...SELECT, '_score']).limit(limit).toArray();
    default: return table.query().where(arg).select(SELECT).limit(limit).toArray();
  }
}

describe('side index: LanceDB facts', () => {
  let root: string;
  let rng: Rng;
  let db: any;

  before(async () => {
    const [seed] = seedList(1, 'lance facts');
    rng = makeRng(seed);
    root = tempRoot('facts');
    db = await connect(root);
  });
  after(() => { db?.close(); rmSync(root, { recursive: true, force: true }); });

  /** A fresh indexed 5k-row table named `name`. */
  async function fixture(name: string): Promise<any> {
    const l = await lance();
    const rows = Array.from({ length: 5000 }, (_, i) => fixtureRow(rng, i));
    const t = await db.createTable(name, rows, { mode: 'overwrite' });
    await buildTextAndScalarIndexes(t);
    await t.createIndex('vector', { config: l.Index.ivfFlat({ numPartitions: 8 }) });
    return t;
  }

  it('MVCC: after deletes and adds, checkout(v) returns exactly v\'s rows for every query kind', async () => {
    const t = await fixture('mvcc');
    const v = await t.version();
    const queries: Array<[string, any]> = [
      ...Array.from({ length: 5 }, () => ['vector', randomVector(rng)] as [string, any]),
      ...Array.from({ length: 5 }, () => ['fts', rng.pick(VOCAB)] as [string, any]),
      ...Array.from({ length: 5 }, () => ['match', rng.pick(VOCAB)] as [string, any]),
      ...Array.from({ length: 5 }, () => ['phrase', rng.pick(PHRASES)] as [string, any]),
      ['scan', `repoName = 'repo-3'`], ['scan', `filePath = 'src/m7.ts'`], ['scan', `id IN ('row-1','row-2','row-4999')`],
    ];
    const at = async (table: any): Promise<string[][]> => Promise.all(queries.map(([k, a]) => runKind(table, k, a, 20).then((r) => r.map((x: any) => `${x.id}\u0000${rowDigest(x)}\u0000${x._distance ?? x._score ?? ''}`))));
    const beforeRows = (await allRows(t, SELECT)).map(rowDigest).sort();
    const beforeAnswers = await at(t);
    // Deletes, and adds that reuse deleted ids with other content.
    const dead = Array.from(new Set(Array.from({ length: 600 }, () => `row-${rng.int(5000)}`)));
    await t.delete(`id IN (${dead.map(esc).join(',')})`);
    await t.add(dead.slice(0, 300).map((id, i) => ({ ...fixtureRow(rng, 5000 + i), id })));
    await t.add(Array.from({ length: 200 }, (_, i) => fixtureRow(rng, 6000 + i)));
    assert.notEqual(await t.version(), v);
    const old = await openTableAt(db, 'mvcc', v);
    assert.deepEqual((await allRows(old, SELECT)).map(rowDigest).sort(), beforeRows, 'full read-back of v differs');
    assert.deepEqual(await at(old), beforeAnswers, 'a query on checkout(v) differs from the same query at v');
    old.close(); t.close();
  });

  it('deletions are a prefilter: top-k still returns k live rows when deleted rows would rank in the top k', async () => {
    const t = await fixture('prefilter');
    const deleted = new Set<string>();
    const kinds: Array<[string, () => any]> = [
      ['vector', () => randomVector(rng)],
      ['fts', () => rng.pick(VOCAB)],
      ['phrase', () => rng.pick(PHRASES)],
    ];
    const failures: string[] = [];
    for (const [kind, arg] of kinds) {
      const count = kind === 'vector' ? 50 : 25;
      for (let i = 0; i < count; i++) {
        const a = arg();
        const top = ids(await runKind(t, kind, a, 10, 2));
        assert.equal(top.length, 10, `${kind} query returned ${top.length} before any delete`);
        await t.delete(`id IN (${top.map(esc).join(',')})`);
        for (const id of top) deleted.add(id);
        const again = ids(await runKind(t, kind, a, 10, 2));
        const leaked = again.filter((id) => deleted.has(id));
        if (again.length !== 10 || leaked.length > 0) failures.push(`${kind} ${JSON.stringify(a).slice(0, 40)}: ${again.length} rows, ${leaked.length} deleted`);
      }
    }
    // A full scan never returns a deleted row either.
    const left = ids(await allRows(t, ['id']));
    assert.equal(left.filter((id) => deleted.has(id)).length, 0);
    assert.equal(left.length, 5000 - deleted.size);
    assert.deepEqual(failures, [], `deletion mask is not a prefilter (the slower fallback is needed):\n${failures.slice(0, 10).join('\n')}`);
    t.close();
  });

  it('restore() after a checkout makes latest equal to v', async () => {
    const t = await fixture('restore');
    const v = await t.version();
    const want = (await allRows(t, SELECT)).map(rowDigest).sort();
    await t.delete(`repoName = 'repo-2'`);
    await t.add([fixtureRow(rng, 9000)]);
    const w = await openTableAt(db, 'restore', v);
    await w.restore();
    const latest = await openTableAt(db, 'restore');
    assert.ok((await latest.version()) > v, 'restore commits a new version');
    assert.deepEqual((await allRows(latest, SELECT)).map(rowDigest).sort(), want);
    w.close(); latest.close(); t.close();
  });

  it('cleanup with the version-cleanup cutoff keeps the current, previous and recent manifests\' versions, removes older ones, and a reader holding one keeps reading it', async () => {
    const t = await fixture('cleanup');
    const versions: Array<{ version: number; time: number; rows: string[] }> = [];
    const snap = async (): Promise<void> => {
      const v = await t.version();
      const time = (await t.listVersions()).find((x: any) => x.version === v).timestamp.getTime();
      versions.push({ version: v, time, rows: (await allRows(t, SELECT)).map(rowDigest).sort() });
    };
    await snap(); // G1
    for (let g = 2; g <= 5; g++) {
      await new Promise((r) => setTimeout(r, 2500));
      await t.delete(`id IN (${Array.from({ length: 50 }, () => esc(`row-${rng.int(5000)}`)).join(',')})`);
      await t.add(Array.from({ length: 40 }, (_, i) => fixtureRow(rng, 10000 * g + i)));
      await snap(); // G2 .. G5
    }
    const [g1, g2, g3, g4, g5] = versions;
    const pin = (v: { version: number; time: number }) => ({ version: v.version, versionTime: new Date(v.time).toISOString() });
    const held = await openTableAt(db, 'cleanup', g4.version);
    const heldQuery = randomVector(rng);
    const heldBefore = ids(await runKind(held, 'vector', heldQuery, 20));

    // The product's cleanup (pruneVersions, with cleanupCutoff). The 1 h margin
    // is simulated away by moving every cutoff Table.optimize is given 1 h
    // later (minus 1.25 s: the versions are 2.5 s apart), as if the versions
    // were an hour older; no real waiting. `optimize` turns the cutoff into an
    // age at call time and prunes later (0.27.2), the reason for the margin.
    const proto = Object.getPrototypeOf(t);
    const real = proto.optimize;
    proto.optimize = function (this: unknown, opts?: { cleanupOlderThan?: Date }) {
      const shifted = opts?.cleanupOlderThan ? { ...opts, cleanupOlderThan: new Date(opts.cleanupOlderThan.getTime() + 3_600_000 - 1250) } : opts;
      return real.call(this, shifted);
    };
    const store = { rawTable: () => t } as unknown as VectorStore;
    const manifest = (cur: typeof g5, prev: typeof g5, recent: Array<typeof g5>): SideManifest => ({
      main: { ...pin(cur), rows: 0, deletedRows: 0 }, side: { ...pin(cur), rows: 0 },
      prev: { main: pin(prev), side: pin(prev) },
      recent: recent.map((r) => ({ main: pin(r), side: pin(r), supersededAt: new Date().toISOString(), measuredMs: 0 })),
    }) as unknown as SideManifest;
    // The retention term set to ~0, so the manifests' version times are the binding term.
    const hoursWas = process.env.CODE_SEARCH_LANCE_RETENTION_HOURS;
    process.env.CODE_SEARCH_LANCE_RETENTION_HOURS = '0.0000001';
    const keptVersions = async (): Promise<number[]> => (await t.listVersions()).map((x: any) => x.version as number);
    try {
      // G5 current, G4 previous: G3 and older go. (G3 is the only one of G1-G3 a recent entry could keep, below.)
      await pruneVersions([store], manifest(g5, g4, [g3]), 0, () => {});
      let kept = await keptVersions();
      console.error(`[lance facts] product cleanup, current G5, previous G4, recent G3: kept ${kept.join(',')} of ${versions.map((x) => x.version).join(',')}`);
      for (const g of [g3, g4, g5]) assert.ok(kept.includes(g.version), `cleanup removed the protected version ${g.version}`);
      for (const g of [g1, g2]) assert.ok(!kept.includes(g.version), `cleanup kept version ${g.version}, older than every manifest it protects`);
      for (const g of [g3, g4, g5]) {
        const o = await openTableAt(db, 'cleanup', g.version);
        assert.deepEqual((await allRows(o, SELECT)).map(rowDigest).sort(), g.rows, `version ${g.version} changed by cleanup`);
        o.close();
      }
      // Without the recent entry, G3 goes too.
      await pruneVersions([store], manifest(g5, g4, []), 0, () => {});
      kept = await keptVersions();
      assert.ok(!kept.includes(g3.version), 'G3 is older than the current and previous manifests and no recent entry keeps it');
      for (const g of [g4, g5]) assert.ok(kept.includes(g.version), `cleanup removed the protected version ${g.version}`);
    } finally {
      proto.optimize = real;
      if (hoursWas === undefined) delete process.env.CODE_SEARCH_LANCE_RETENTION_HOURS; else process.env.CODE_SEARCH_LANCE_RETENTION_HOURS = hoursWas;
    }
    assert.deepEqual(ids(await runKind(held, 'vector', heldQuery, 20)), heldBefore, 'a held reader changed answers after cleanup');
    assert.deepEqual((await allRows(held, SELECT)).map(rowDigest).sort(), g4.rows);
    held.close(); t.close();
  });

  it('side flat vector search equals bypassVectorIndex() on the same rows; distance type matches main\'s index', async () => {
    const l = await lance();
    const main = await fixture('main');
    const stats = await main.indexStats('vector_idx');
    assert.equal(stats?.indexType, 'IVF_FLAT');
    const side = await db.createEmptyTable('side', await main.schema(), { mode: 'overwrite' });
    const rows = Array.from({ length: 500 }, (_, i) => fixtureRow(rng, 20000 + i));
    await side.add(rows);
    // The same rows in an indexed table, searched with the index bypassed.
    const ref = await db.createTable('ref', rows, { mode: 'overwrite' });
    await ref.createIndex('vector', { config: l.Index.ivfFlat({ numPartitions: 4 }) });
    const byId = new Map(rows.map((r) => [String(r.id), r.vector as number[]]));
    for (let i = 0; i < 20; i++) {
      const q = randomVector(rng);
      const a = await side.search(q).select(['id', '_distance']).limit(10).toArray();
      const b = await ref.search(q).bypassVectorIndex().select(['id', '_distance']).limit(10).toArray();
      assert.deepEqual(ids(a), ids(b));
      for (let j = 0; j < a.length; j++) {
        assert.ok(Math.abs(a[j]._distance - b[j]._distance) < 1e-5);
        // Main's index metric, computed here: l2 is squared euclidean.
        const v = byId.get(String(a[j].id))!;
        const want = stats?.distanceType === 'l2' ? v.reduce((s, x, k) => s + (x - q[k]) ** 2, 0) : NaN;
        assert.ok(Math.abs(a[j]._distance - want) < 1e-3, `side distance ${a[j]._distance} is not ${stats?.distanceType} (${want})`);
      }
    }
    main.close(); side.close(); ref.close();
  });
});
