/**
 * IDF-corrected text merge. A side row must
 * score as it would in the table a fold-in makes (main + side), so a merged
 * answer orders as that one table would. Reference = one table holding
 * main's rows (the same ones deleted, not optimized: Lance keeps deleted rows
 * in its statistics until then) plus the side's rows.
 *
 * Corpus: this package's own source, in 40-line chunks (real code and
 * comments, so the analyzer check covers identifiers and English words).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { LocalExecutor, type QuerySpec } from '../table-executor.js';
import { MergingExecutor, mergeResults } from '../side-index/merging-executor.js';
import { openSnapshot } from '../side-index/snapshot.js';
import { MAIN_TABLE, SIDE_TABLE, type SideManifest } from '../side-index/manifest.js';
import { analyze, docStats, idf, stemEnglish } from '../side-index/bm25-merge.js';
import { identifierParts } from '../vector-store.js';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const NEW_TERM = 'zqxjnewterm';
const REL = 1e-4;

interface Row { id: string; repoName: string; contextualizedContent: string; contentSplit: string }

function corpus(): Row[] {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '__tests__') walk(f); } else if (e.name.endsWith('.ts')) files.push(f);
    }
  };
  walk(SRC);
  const rows: Row[] = [];
  for (const [k, f] of files.entries()) {
    const lines = readFileSync(f, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 40) {
      const text = lines.slice(i, i + 40).join('\n');
      if (!/[A-Za-z]/.test(text)) continue;
      rows.push({ id: `f${k}-${i}`, repoName: `r${k % 3}`, contextualizedContent: text, contentSplit: identifierParts(text) });
    }
  }
  return rows;
}

async function lance(): Promise<any> {
  try { return await import('@lancedb/lancedb'); } catch { return null; }
}

async function indexed(l: any, db: any, name: string, rows: Row[]): Promise<any> {
  const t = await db.createTable(name, rows, { mode: 'overwrite' });
  await t.createIndex('contextualizedContent', { config: l.Index.fts({ withPosition: true, removeStopWords: false }), name: 'contextualizedContent_idx' });
  await t.createIndex('contentSplit', { config: l.Index.fts({ withPosition: false, removeStopWords: false }), name: 'contentSplit_idx' });
  return t;
}

const inIds = (ids: string[]): string => `id IN (${ids.map((i) => `'${i}'`).join(',')})`;

/** Scores of `ids` on `table` for `spec` (statistics do not depend on `where`). */
async function scoresOn(table: any, spec: QuerySpec & { kind: 'fts' | 'match' | 'phrase' }, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const where = spec.where ? `(${spec.where}) AND ${inIds(ids)}` : inIds(ids);
  const rows = await new LocalExecutor(table).run({ ...spec, select: ['id', '_score'], limit: ids.length, where });
  return new Map(rows.map((r: any) => [r.id, r._score]));
}

const close = (a: number, b: number, rel = REL): boolean => Math.abs(a - b) <= rel * Math.max(1, Math.abs(b));

describe('side index: IDF-corrected text merge', () => {
  let l: any;
  let dir: string;
  let main: any, side: any, ref: any;
  let mainRows: Row[], sideRows: Row[], deleted: string[];
  let ex: MergingExecutor;
  const q: Record<string, string> = {};

  before(async () => {
    l = await lance();
    if (!l) return;
    dir = mkdtempSync(join(tmpdir(), 'kc-s6-'));
    const all = corpus();
    // Side: the chunks of every 25th file (new files), edited copies of 30 main
    // rows (their originals deleted from main, as a side run does), and a term
    // main has never seen in 3 of those copies.
    const isNewFile = (r: Row): boolean => Number(r.id.slice(1).split('-')[0]) % 25 === 0;
    mainRows = all.filter((r) => !isNewFile(r));
    const edited = mainRows.filter((_, i) => i % 50 === 7).slice(0, 30);
    deleted = edited.map((r) => r.id);
    sideRows = [
      ...all.filter(isNewFile),
      ...edited.map((r, i) => {
        const text = `${r.contextualizedContent}\n// edited ${i < 3 ? NEW_TERM : ''} handler`;
        return { ...r, id: `${r.id}-v2`, contextualizedContent: text, contentSplit: identifierParts(text) };
      }),
    ];
    const db = await l.connect(dir);
    main = await indexed(l, db, MAIN_TABLE, mainRows);
    await main.delete(inIds(deleted));
    side = await indexed(l, db, SIDE_TABLE, sideRows);
    ref = await indexed(l, db, 'reference', [...mainRows, ...sideRows]);
    await ref.delete(inIds(deleted));
    ex = new MergingExecutor(new LocalExecutor(main), new LocalExecutor(side), { generation: 1, mainDeletedRows: deleted.length });

    // Query terms picked from the data: df counted over main's rows.
    const df = new Map<string, number>();
    const raw = new Map<string, string>();
    for (const r of mainRows) for (const w of new Set(r.contextualizedContent.split(/[^A-Za-z0-9]+/))) {
      const t = analyze(w)[0];
      if (!t || t.length < 4) continue;
      if (!raw.has(t)) raw.set(t, w);
      df.set(t, (df.get(t) ?? 0) + 1);
    }
    const sideTerms = new Set(sideRows.flatMap((r) => analyze(r.contextualizedContent)));
    const pick = (lo: number, hi: number): string => {
      const t = [...df].filter(([t, n]) => n >= lo && n <= hi && sideTerms.has(t) && /^[a-z]+$/.test(raw.get(t)!)).sort((a, b) => a[0].localeCompare(b[0]))[0];
      assert.ok(t, `a term with main df in [${lo}, ${hi}] that the side holds`);
      return raw.get(t[0])!;
    };
    q.rare = pick(2, 4);
    q.medium = pick(20, 60);
    q.common = pick(Math.floor(mainRows.length / 4), mainRows.length);
    q.absent = NEW_TERM;
  });

  after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('the analyzer scores real code exactly as Lance does (tokenizer, long tokens, stemmer, folding)', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    // Exact statistics of the reference table's live rows... with the deleted
    // rows still counted, as Lance does: use the table built before deletes.
    const db = await l.connect(dir);
    const rows = [...mainRows, ...sideRows];
    const fresh = await indexed(l, db, 'analyzer', rows);
    const docs = rows.map((r) => analyze(r.contextualizedContent));
    const n = rows.length;
    const avgdl = docs.reduce((a, d) => a + d.length, 0) / n;
    const df = new Map<string, number>();
    for (const d of docs) for (const x of new Set(d)) df.set(x, (df.get(x) ?? 0) + 1);
    const vocab = [...new Set(rows.flatMap((r) => r.contextualizedContent.split(/[^\p{Alphabetic}\p{N}]+/u)).filter((w) => w.length > 1))].sort();
    let checked = 0;
    const bad: string[] = [];
    for (let i = 0; i < vocab.length; i += Math.max(1, Math.floor(vocab.length / 400))) {
      const w = vocab[i];
      const terms = new Set(analyze(w));
      for (const r of await fresh.search(w, 'fts', 'contextualizedContent').select(['contextualizedContent', '_score']).limit(5).toArray()) {
        const { dl, tf } = docStats(r.contextualizedContent, terms);
        let s = 0;
        for (const [x, f] of tf) s += idf(n, df.get(x)!) * (f * 2.2) / (f + 1.2 * (0.25 + (0.75 * dl) / avgdl));
        checked++;
        if (!close(s, r._score)) bad.push(`${w}: lance ${r._score} here ${s}`);
      }
    }
    assert.ok(checked > 1000, `checked ${checked}`);
    assert.deepEqual(bad.slice(0, 10), []);
    // A few Porter2 reference stems (Snowball's own examples).
    const cases: Record<string, string> = {
      consign: 'consign', consigned: 'consign', consigning: 'consign', consignment: 'consign', knack: 'knack', knackeries: 'knackeri',
      generously: 'generous', generate: 'generat', communism: 'communism', skies: 'sky', dying: 'die', hoped: 'hope', hopping: 'hop',
      constructor: 'constructor', yearly: 'year', cried: 'cri', ties: 'tie', running: 'run',
    };
    for (const [w, s] of Object.entries(cases)) assert.equal(stemEnglish(w), s, w);
  });

  const specs = (text: string, where?: string, limit = 30): Array<QuerySpec & { kind: 'fts' | 'match' | 'phrase' }> => [
    { kind: 'fts', text, column: 'contextualizedContent', select: ['id', 'repoName', 'contextualizedContent', '_score'], limit, where },
    { kind: 'match', text, column: 'contextualizedContent', and: false, select: ['id', '_score'], limit, where },
    { kind: 'match', text: identifierParts(text) || text, column: 'contentSplit', select: ['id', 'repoName', '_score'], limit, where },
  ];

  /** Every side row a merged answer holds scores as in the reference. */
  async function sideRowsMatch(text: string, where?: string, limit?: number): Promise<number> {
    let seen = 0;
    for (const spec of specs(text, where, limit)) {
      const rows = await ex.run(spec);
      const sideIds = rows.filter((r: any) => sideRows.some((s) => s.id === r.id)).map((r: any) => r.id);
      const want = await scoresOn(ref, spec, sideIds);
      for (const r of rows) {
        if (!want.has(r.id)) continue;
        seen++;
        assert.ok(close(r._score, want.get(r.id)!), `${spec.kind}/${spec.column} "${text}" ${r.id}: merged ${r._score}, reference ${want.get(r.id)}`);
      }
    }
    return seen;
  }

  it('1. a side row scores as it does once in main: rare, common, multi-term, and a term main lacks', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    for (const text of [q.rare, q.common, q.medium, `${q.rare} ${q.common} ${q.medium}`, q.absent, `${q.absent} ${q.common}`]) {
      const seen = await sideRowsMatch(text, undefined, 300);
      assert.ok(seen > 0, `"${text}": some side row in the answer`);
    }
    // phrase: the same BM25 sum (checked on a two-word phrase the side holds).
    const phrase = 'edited handler';
    const spec: QuerySpec & { kind: 'phrase' } = { kind: 'phrase', text: phrase, column: 'contextualizedContent', select: ['id', '_score'], limit: 40 };
    const rows = await ex.run(spec);
    const want = await scoresOn(ref, spec, rows.map((r: any) => r.id));
    assert.ok(rows.some((r: any) => r.id.endsWith('-v2')));
    for (const r of rows) assert.ok(close(r._score, want.get(r.id)!), `phrase ${r.id}: ${r._score} vs ${want.get(r.id)}`);
    // Main rows too: every row of a merged answer is on the reference's scale.
    for (const text of [q.rare, `${q.rare} ${q.common} ${q.medium}`, `${q.absent} ${q.medium}`]) {
      for (const s of specs(text)) {
        const got = await ex.run(s);
        const ref1 = await scoresOn(ref, s, got.map((r: any) => r.id));
        for (const r of got) assert.ok(close(r._score, ref1.get(r.id)!), `${s.kind}/${s.column} "${text}" ${r.id}: ${r._score} vs ${ref1.get(r.id)}`);
      }
    }
  });

  it('2. a mixed answer (main and side rows) orders as the one table would', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    let mixed = 0;
    for (const text of [q.rare, q.medium, `${q.rare} ${q.medium}`, `${q.medium} ${q.common}`, `${q.absent} ${q.medium}`, 'edited handler']) {
      for (const spec of specs(text)) {
        const s10 = { ...spec, limit: 10 };
        const got = await ex.run(s10);
        const want = await new LocalExecutor(ref).run({ ...s10, select: ['id', '_score'] });
        const fromSide = got.filter((r: any) => sideRows.some((s) => s.id === r.id)).length;
        if (fromSide > 0 && fromSide < got.length) mixed++;
        assert.equal(got.length, want.length, `${text}: length`);
        // The reference's scores of the merged rows, position by position,
        // equal the reference's own answer (ties broken the same way).
        const refScore = await scoresOn(ref, spec, got.map((r: any) => r.id));
        for (let i = 0; i < got.length; i++) {
          assert.ok(close(refScore.get(got[i].id)!, want[i]._score),
            `${spec.kind}/${spec.column} "${text}" #${i}: merged ${got.map((r: any) => r.id).join(',')} reference ${want.map((r: any) => r.id).join(',')}`);
        }
      }
    }
    assert.ok(mixed >= 3, `mixed answers checked: ${mixed}`);
  });

  it('3. statistics are read again when the pinned main version changes (fold-in)', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    const db = await l.connect(dir);
    const m0 = await db.openTable(MAIN_TABLE);
    const s0 = await db.openTable(SIDE_TABLE);
    const manifest = (mainV: number, sideV: number, generation: number, deletedRows: number): SideManifest => ({
      format: 1, generation, publishedAt: new Date().toISOString(),
      main: { version: mainV, rows: 0, deletedRows }, side: { version: sideV, rows: 0 }, prev: null, commits: {},
    } as unknown as SideManifest);
    const g1 = manifest(await m0.version(), await s0.version(), 1, deleted.length);
    const snap1 = await openSnapshot(db, g1);
    const spec: QuerySpec & { kind: 'fts' } = { kind: 'fts', text: `${q.absent} ${q.rare}`, column: 'contextualizedContent', select: ['id', '_score'], limit: 20 };
    const before1 = await snap1.executor.run(spec);
    // Fold-in: the side's rows go to main (optimize), the side gets new rows
    // holding the same new term.
    await m0.add(sideRows);
    await m0.optimize();
    const extra = sideRows.slice(0, 5).map((r) => ({ ...r, id: `${r.id}-v3`, contextualizedContent: `${r.contextualizedContent} ${NEW_TERM} ${q.rare}` }))
      .map((r) => ({ ...r, contentSplit: identifierParts(r.contextualizedContent) }));
    await s0.delete('true');
    await s0.add(extra);
    await s0.optimize();
    const g2 = manifest(await m0.version(), await s0.version(), 2, 0);
    const snap2 = await openSnapshot(db, g2);
    const got = await snap2.executor.run(spec);
    // Main's optimize keeps the 30 deleted rows in its statistics (deletions
    // under the compaction threshold are not materialized), so the reference
    // holds them deleted too.
    const ref2 = await indexed(l, db, 'reference2', [...mainRows, ...sideRows, ...extra]);
    await ref2.delete(inIds(deleted));
    const want = await scoresOn(ref2, spec, got.map((r: any) => r.id));
    const v3 = got.filter((r: any) => r.id.endsWith('-v3'));
    assert.ok(v3.length > 0);
    for (const r of v3) assert.ok(close(r._score, want.get(r.id)!), `${r.id}: ${r._score} vs ${want.get(r.id)}`);
    // The fold-in moved the statistics: a row of the same text (the -v2
    // copy, side before, main after) scores differently, so statistics kept
    // from g1 would be wrong for g2.
    const v2 = before1.find((r: any) => r.id.endsWith('-v2') && sideRows.find((s) => s.id === r.id)!.contextualizedContent.includes(NEW_TERM));
    assert.ok(v2, 'a side row with the new term before the fold-in');
    const after2 = (await scoresOn(ref2, spec, [v2.id])).get(v2.id)!;
    assert.ok(!close(after2, v2._score, 0.01), `fold-in moved ${v2.id}: ${v2._score} -> ${after2}`);
    assert.ok(close((got.find((r: any) => r.id === v2.id) ?? { _score: after2 })._score, after2));
    // The older snapshot still answers from its own pinned statistics.
    assert.deepEqual((await snap1.executor.run(spec)).map((r: any) => [r.id, r._score]), before1.map((r: any) => [r.id, r._score]));
    snap1.close();
    snap2.close();
  });

  it('4. repo-filtered and unfiltered answers are both corrected; deleted main rows never appear', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    for (const repo of ['r0', 'r1', 'r2']) {
      const where = `repoName = '${repo}'`;
      for (const text of [q.rare, `${q.medium} ${q.common}`, `${q.absent} handler`]) {
        await sideRowsMatch(text, where);
        for (const spec of specs(text, where)) {
          const rows = await ex.run({ ...spec, select: ['id', 'repoName', '_score'] });
          for (const r of rows) assert.equal(r.repoName, repo);
        }
      }
    }
    // Deleted main rows: each edited original holds the words of its copy, so
    // it would rank where its copy does if it were not deleted.
    for (const id of deleted.slice(0, 10)) {
      const words = mainRows.find((r) => r.id === id)!.contextualizedContent.split(/[^A-Za-z]+/).filter((w) => w.length > 6).slice(0, 4).join(' ');
      for (const spec of specs(words)) {
        const rows = await ex.run({ ...spec, limit: 50 });
        assert.ok(!rows.some((r: any) => deleted.includes(r.id)), `deleted row in "${words}"`);
        assert.ok(rows.length === 50 || rows.length === (await new LocalExecutor(ref).run({ ...spec, limit: 50 })).length);
      }
    }
  });

  it('5. a failing statistics read falls back to the plain merge (one warning), snapshot-gone still maps', async (t) => {
    if (!l) return t.skip('lancedb unavailable');
    // The statistics queries go through run(); the searches through runTable().
    class Failing extends LocalExecutor {
      constructor(table: any, private readonly err: Error) { super(table); }
      override run(): Promise<any[]> { return Promise.reject(this.err); }
    }
    const warn = t.mock.method(console, 'error', () => {});
    const broken = new MergingExecutor(new Failing(main, new Error('stats boom')), new LocalExecutor(side), { generation: 1, mainDeletedRows: deleted.length });
    for (const text of [q.rare, `${q.medium} ${q.common}`]) {
      for (const spec of specs(text)) {
        const got = await broken.run(spec);
        const plain = mergeResults(spec, await new LocalExecutor(main).runTable(spec), await new LocalExecutor(side).runTable(spec)).toArray();
        assert.deepEqual(got.map((r: any) => [r.id, r._score]), plain.map((r: any) => [r.id, r._score]), `${spec.kind}/${spec.column} "${text}"`);
        if (got.length > 0) assert.deepEqual(Object.keys(got[0].toJSON()).sort(), [...spec.select].sort(), 'the added text column is dropped');
      }
    }
    assert.equal(warn.mock.calls.filter((c) => /rescor/i.test(String(c.arguments[0]))).length, 1, 'one warning per snapshot');
    const gone = new MergingExecutor(new Failing(main, new Error('lance error: Not found: x/data/1.lance')), new LocalExecutor(side), { generation: 7 });
    await assert.rejects(gone.run(specs(q.rare)[0]), (e: any) => e?.constructor?.name === 'SnapshotGoneError');
  });
});
