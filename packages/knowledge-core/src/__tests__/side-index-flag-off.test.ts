/**
 * Flag-off identity: with CODE_SEARCH_SIDE_INDEX
 * unset, the executor calls and QuerySpecs a fixed search sequence produces,
 * the answers, and the rows and embedding traffic of an index run equal what
 * commit 250186a (before the side index) produced on the same fixture.
 *
 * Orders that 250186a itself does not keep from run to run (rows of equal
 * score, hybrid scores that fuse tied ranks, the order of ids in an `id = .. OR id = ..` filter that follows
 * them, the order of texts inside one embedding request) are sorted before
 * comparing; everything else is compared as it came.
 *
 * The golden file `fixtures/flag-off-250186a.json` was recorded by running
 * this very test on 250186a with SIDE_FLAGOFF_RECORD=<path>. Re-record only
 * from a checkout without the side index.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRetriever } from '../indexer.js';
import { LocalExecutor } from '../table-executor.js';
import { fn, withKbFixture } from './kb-fixture.js';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', '__tests__', 'fixtures', 'flag-off-250186a.json');

const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

describe('side index flag off: identical to the code before the side index', () => {
  it('executor calls, QuerySpecs, answers, rows and embedding traffic equal 250186a', async (t) => {
    const prevFlag = process.env.CODE_SEARCH_SIDE_INDEX;
    delete process.env.CODE_SEARCH_SIDE_INDEX;
    delete process.env.CODE_SEARCH_SEARCH_HOST_SOCKET;
    const proto = LocalExecutor.prototype as any;
    const orig = { run: proto.run, runArrow: proto.runArrow, listIndices: proto.listIndices, countRows: proto.countRows };
    try {
      await withKbFixture(t, async (f) => {
        f.repo('alpha', { 'src/a.ts': fn('alphaOne') + fn('alphaTwo'), 'src/b.ts': fn('alphaThree') });
        f.repo('beta', { 'lib/c.ts': fn('betaOne') + fn('betaTwo'), 'README.md': '# beta\nthe beta service\n' });
        await f.index();
        // An incremental run: a changed file, a deleted file, a new repo.
        f.write('alpha', 'src/a.ts', fn('alphaOne', ' + 1') + fn('alphaTwo'));
        f.git('alpha', 'rm', '-q', 'src/b.ts');
        f.commit('alpha');
        f.repo('gamma', { 'g.ts': fn('gammaOne') });
        await f.index();

        const norm = (v: unknown): string => JSON.stringify(v, (_k, x) => (
          ArrayBuffer.isView(x) ? Array.from(x as unknown as ArrayLike<number>, r6) : typeof x === 'number' ? r6(x) : x
        )).split(f.project).join('PROJECT')
          .replace(/(?:id = '[0-9a-f]+')(?: OR id = '[0-9a-f]+')+/g, (m) => m.split(' OR ').sort().join(' OR '));
        const calls: string[] = [];
        for (const m of ['run', 'runArrow'] as const) {
          proto[m] = function (this: unknown, spec: unknown) { calls.push(`${m} ${norm(spec)}`); return orig[m].call(this, spec); };
        }
        for (const m of ['listIndices', 'countRows'] as const) {
          proto[m] = function (this: unknown) { calls.push(m); return orig[m].call(this); };
        }
        const answers: string[] = [];
        const r = await getRetriever(f.project, f.config);
        for (const q of ['alphaOne sum', 'betaTwo', 'gamma service', 'return alphaThree']) {
          for (const mode of ['bm25', 'vector', undefined] as const) {
            const res = await r.retrieve(q, mode ? { mode } : undefined);
            const ranked = res.chunks.map((c) => ({ id: c.chunk.id, score: r6(c.score) }))
              .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
            // Hybrid scores fuse ranks, and 250186a breaks bm25 ties differently from run to run:
            // compare the set of answers and the top one only.
            answers.push(mode
              ? `${mode} ${q} => ${ranked.map((c) => `${c.id}@${c.score}`).join(',')}`
              : `hybrid ${q} => top ${ranked.length ? `${res.chunks[0].chunk.id}@${r6(res.chunks[0].score)}` : 'none'}; set ${ranked.map((c) => c.id).sort().join(',')}`);
          }
        }
        const store = f.storage().vectors;
        answers.push(`entities ${(await store.searchByEntityName(['alphaOne', 'betaTwo'], 10)).map((c) => c.chunk.id).sort().join(',')}`);
        answers.push(`phrase ${(await store.phraseSearch('alphaOneSum', 10)).map((c) => c.chunk.id).sort().join(',')}`);
        answers.push(`ranges ${JSON.stringify(await store.fileChunkRanges([{ repoName: 'alpha', filePath: 'src/a.ts' }, { repoName: 'beta', filePath: 'lib/c.ts' }]))}`);

        const rows = (await f.rows()).map((c) => `${c.id}|${sha(c.content)}`).sort();
        const capture = {
          calls: calls.map((c) => c.length > 4000 ? `${c.slice(0, 200)}#${sha(c)}` : c),
          answers,
          rows,
          embedded: f.embedded(),
          requests: f.requests().map((inp) => inp.map(sha).sort().join(' ')).sort(),
        };
        assert.ok(calls.length > 20, 'the spy saw the executor calls of the sequence');
        const recordTo = process.env.SIDE_FLAGOFF_RECORD;
        if (recordTo) { writeFileSync(recordTo, `${JSON.stringify(capture, null, 1)}\n`); return; }
        assert.ok(existsSync(GOLDEN), `golden file ${GOLDEN} missing`);
        assert.deepEqual(capture, JSON.parse(readFileSync(GOLDEN, 'utf8')));
      });
    } finally {
      Object.assign(proto, orig);
      if (prevFlag === undefined) delete process.env.CODE_SEARCH_SIDE_INDEX; else process.env.CODE_SEARCH_SIDE_INDEX = prevFlag;
    }
  });
});
