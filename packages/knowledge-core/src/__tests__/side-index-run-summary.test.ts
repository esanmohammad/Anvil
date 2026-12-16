/**
 * With the side index on, every run logs the "index run <project>: ..." summary
 * line of the flag-off runs (same fields; external log parsers read it),
 * plus a trailing field naming the kind of run: "side run" or "fold-in (<reason>)".
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { indexFromPath } from '../indexer.js';
import { fn, withKbFixture } from './kb-fixture.js';

const SUMMARY = /^index run (\S+): (\d+\.\d)s; changed repos (\d+); rows written (\d+), deleted (\d+); optimize (yes|no); rewrote \d+\.\d{3} GB; generation bumps (\d+); (side run|fold-in \((?:window|deletions|size)\))$/;
// A looser log-parser regex, as an external reader of the summary may use (unanchored at the end).
const LOOSE = /index run ([^:]+): ([\d.,]+)\s*s\b;\s*changed repos (\d+);\s*rows written (\d+), deleted (\d+);\s*optimize (yes|no);\s*rewrote ([\d.]+)\s*GB;\s*generation bumps (\d+)/;

function withEnv<T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; process.env[k] = v; }
  return body().finally(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

describe('side index: the run summary line', () => {
  it('a side run, a run with no change and a fold-in each log one summary line, with their kind', async (t) => {
    await withEnv({ CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' }, () => withKbFixture(t, async (f) => {
      let lines: string[] = [];
      const index = async (): Promise<void> => {
        lines = [];
        await indexFromPath(f.project, f.ws, { config: f.config, onProgress: (l) => lines.push(l) });
      };
      const summaries = (): RegExpExecArray[] => lines.filter((l) => l.startsWith('index run ')).map((l) => {
        const m = SUMMARY.exec(l);
        assert.ok(m, `summary line shape: ${l}`);
        assert.ok(LOOSE.test(l), `the looser parser reads it: ${l}`);
        return m;
      });
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta') });
      f.repo('r1', { 'src/c.ts': fn('delta') });
      await index(); // bootstrap: embedding an empty index logs the flag-off line first, the side run's line last
      assert.equal(SUMMARY.exec(lines.filter((l) => l.startsWith('index run ')).pop()!)![8], 'side run');

      f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
      f.commit('r0');
      await index();
      const side = summaries();
      const last = side[side.length - 1];
      assert.equal(last[8], 'side run');
      assert.equal(last[3], '1', 'changed repos');
      assert.ok(Number(last[4]) > 0, 'rows written');
      assert.ok(Number(last[5]) > 0, 'rows deleted');
      assert.equal(last[6], 'yes', 'the side index optimize');
      assert.ok(Number(last[2]) >= 0 && Number(last[7]) >= 1, 'duration and the publish bump');

      await index(); // nothing changed
      const idle = summaries();
      assert.equal(idle.length, 1);
      assert.deepEqual([idle[0][3], idle[0][4], idle[0][5], idle[0][6], idle[0][8]], ['0', '0', '0', 'no', 'side run']);

      f.write('r0', 'src/b.ts', fn('gamma'));
      f.commit('r0');
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => index());
      const fold = summaries();
      assert.equal(fold.length, 1, 'one line per run');
      assert.equal(fold[0][8], 'fold-in (size)');
      assert.equal(fold[0][6], 'yes', 'the fold-in optimizes main');
      assert.ok(Number(fold[0][4]) > 0);
    }));
  });
});
