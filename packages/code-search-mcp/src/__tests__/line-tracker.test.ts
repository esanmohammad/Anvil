/**
 * The pure parts of get_line_history against git itself: the diff of
 * myers.ts equals `git diff --no-indent-heuristic` (the diff `git log -L` uses
 * inside; plain `git diff` and GitHub move some changes with the indent
 * heuristic), and line-tracker.ts over the first-parent chains of random
 * histories, fed by git's own patches and by myers.ts, lists exactly the
 * commits of `git log --first-parent -L a,b:path`. Rerun one case with
 * LINE_HISTORY_SEED=<seed>.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { diffLines, splitLines, type Change } from '../history/myers.js';
import { excerpt, trackStep, type Span } from '../history/line-tracker.js';
import { generate, gitAsync, gitLineLog, randomRange, Rng } from './_history-gen.js';
import { tmp } from './_harness.js';

const dir = tmp('cs-tracker-');
after(() => rmSync(dir, { recursive: true, force: true }));

/** `git diff --no-index` of two texts: its hunks as changes, or its whole patch. */
function gitDiff(a: string, b: string, args: string[]): string {
  writeFileSync(join(dir, 'a'), a);
  writeFileSync(join(dir, 'b'), b);
  try {
    execFileSync('git', ['diff', '--no-index', ...args, 'a', 'b'], { cwd: dir, stdio: 'pipe' });
    return '';
  } catch (err) {
    return (err as { stdout: Buffer }).stdout.toString();
  }
}
/** The changes of a -U0 patch: one per hunk ("-k,0" / "+k,0": nothing, after line k). */
const hunksAsChanges = (patch: string): Change[] => [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
  const [oldStart, oldLen, newStart, newLen] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  return { i1: oldLen === 0 ? oldStart : oldStart - 1, chg1: oldLen, i2: newLen === 0 ? newStart : newStart - 1, chg2: newLen };
});

describe('splitLines', () => {
  it('keeps each line\'s newline; a last line without one stays different', () => {
    assert.deepEqual(splitLines(''), []);
    assert.deepEqual(splitLines('a\nb'), ['a\n', 'b']);
    assert.deepEqual(splitLines('a\n\n'), ['a\n', '\n']);
    assert.equal(diffLines(splitLines('a\nb'), splitLines('a\nb\n')).length, 1);
  });
});

describe('the diff is git\'s', () => {
  const ALPHA = ['', '{', '}', '    x', '    y', 'f()', '        z', 'end', 'a', 'b'];
  for (const [label, size, edits, cases] of [['small files', 25, 4, 300], ['larger files', 300, 40, 40]] as const) {
    it(`myers.ts equals git diff --no-indent-heuristic (${label}, ${cases} seeded cases)`, () => {
      const rng = new Rng(4242 + size);
      for (let t = 0; t < cases; t++) {
        const a = Array.from({ length: rng.int(size) }, () => rng.pick(ALPHA));
        const b = [...a];
        for (let e = 0, k = 1 + rng.int(edits); e < k; e++) {
          const i = rng.int(b.length + 1);
          const r = rng.next();
          if (r < 0.4) b.splice(i, 0, ...Array.from({ length: 1 + rng.int(4) }, () => rng.pick(ALPHA)));
          else if (r < 0.7) b.splice(i, 1 + rng.int(3));
          else b.splice(i, 1 + rng.int(2), ...Array.from({ length: 1 + rng.int(3) }, () => rng.pick(ALPHA)));
        }
        const ta = a.join('\n') + (a.length && rng.next() < 0.9 ? '\n' : '');
        const tb = b.join('\n') + (b.length && rng.next() < 0.9 ? '\n' : '');
        const want = hunksAsChanges(gitDiff(ta, tb, ['-U0', '--no-indent-heuristic']));
        const case_ = `case ${t}: ${JSON.stringify(ta)} -> ${JSON.stringify(tb)}`;
        assert.deepEqual(diffLines(splitLines(ta), splitLines(tb)), want, case_);
      }
    });
  }

  it('places a change git diff\'s indent heuristic moves where git log -L has it', () => {
    const a = '    x\n    x\nf()\n{\n    y\n{\nend\n';
    const b = '    x\n    x\n        z\n    y\n    x\nf()\n{\n    y\n{\nend\n';
    assert.deepEqual(hunksAsChanges(gitDiff(a, b, ['-U0'])), [{ i1: 1, chg1: 0, i2: 1, chg2: 3 }]); // heuristic: lines 2-4 inserted
    assert.deepEqual(diffLines(splitLines(a), splitLines(b)), [{ i1: 2, chg1: 0, i2: 2, chg2: 3 }]); // git -L: lines 3-5
  });
});

describe('trackStep', () => {
  const ch = (i1: number, chg1: number, i2: number, chg2: number): Change => ({ i1, chg1, i2, chg2 });
  const span = (a: number, b: number): Span => ({ start: a - 1, end: b });
  it('moves an untouched range by the changes above it', () => {
    assert.deepEqual(trackStep(span(10, 12), [ch(0, 0, 0, 3), ch(20, 1, 23, 2)]), { touched: [], parent: span(7, 9) });
    assert.deepEqual(trackStep(span(10, 12), [ch(2, 2, 2, 0)]), { touched: [], parent: span(12, 14) });
  });
  it('a deletion right before or right after the range does not touch it; one inside does', () => {
    assert.equal(trackStep(span(5, 8), [ch(4, 2, 4, 0)]).touched.length, 0); // after line 4
    assert.equal(trackStep(span(5, 8), [ch(8, 2, 8, 0)]).touched.length, 0); // after line 8
    const inside = trackStep(span(5, 8), [ch(6, 2, 6, 0)]); // after line 6
    assert.equal(inside.touched.length, 1);
    assert.deepEqual(inside.parent, span(5, 10));
  });
  it('a change inside maps to its whole old span; all-new lines have no parent range', () => {
    assert.deepEqual(trackStep(span(5, 6), [ch(2, 6, 2, 8)]).parent, span(3, 8));
    assert.equal(trackStep(span(3, 4), [ch(2, 0, 2, 3)]).parent, null);
    assert.deepEqual(trackStep(span(3, 6), [ch(2, 0, 2, 3)]).parent, span(3, 3));
  });
  it('the excerpt keeps the range\'s lines and counts unchanged lines it cannot show', () => {
    const changes = [ch(1, 1, 1, 1), ch(9, 1, 9, 1)];
    const text = { old: (i: number) => `o${i + 1}\n`, new: (i: number) => (i < 4 || i > 7 ? `n${i + 1}\n` : undefined) };
    const lines = excerpt(span(2, 10), changes, changes, text);
    assert.deepEqual(lines.map((l) => `${l.sign}${l.old ?? ''}/${l.new ?? ''}:${l.text}`), [
      '-2/:o2', '+/2:n2', ' 3/3:n3', ' 4/4:n4', '…/:4', ' 9/9:n9', '-10/:o10', '+/10:n10',
    ]);
  });
});

/**
 * The tracker over a first-parent chain: the SHAs of the commits that touched
 * the range. Each commit's changes are git's (`git diff -M -U0
 * --no-indent-heuristic C^1 C`) and must equal myers.ts on the two versions;
 * the tracker is fed myers.ts's, as get_line_history is. `memo` keeps git's
 * answers for the ranges of one repository.
 */
async function trackWithGit(repo: string, start: string, a: number, b: number, path: string, memo: Map<string, Promise<string>>): Promise<string[]> {
  const run = (...args: string[]): Promise<string> => {
    const key = args.join('\0');
    if (!memo.has(key)) memo.set(key, gitAsync(repo, ...args));
    return memo.get(key)!;
  };
  const chain = (await run('rev-list', '--first-parent', '--parents', start)).trim().split('\n').map((l) => l.split(' '));
  let span: Span | null = { start: a - 1, end: b };
  let cur = path;
  const out: string[] = [];
  for (const [sha, parent] of chain) {
    if (!span) break;
    if (!parent) { out.push(sha); break; } // the root commit added the file
    const status = (await run('diff', '-M', '--name-status', '-z', parent, sha)).split('\0');
    let kind: string | null = null;
    let from = cur;
    for (let i = 0; i < status.length - 1;) {
      const code = status[i++];
      const p1 = status[i++];
      const p2 = code[0] === 'R' || code[0] === 'C' ? status[i++] : p1;
      if (p2 === cur) { kind = code[0]; from = code[0] === 'R' ? p1 : cur; }
    }
    if (kind === null) continue;
    if (kind === 'A' || kind === 'C') { out.push(sha); break; }
    const patch = await run('diff', '-M', '-U0', '--no-indent-heuristic', parent, sha, '--', ...(from === cur ? [cur] : [from, cur]));
    const changes = diffLines(splitLines(await run('show', `${parent}:${from}`)), splitLines(await run('show', `${sha}:${cur}`)));
    assert.deepEqual(changes, hunksAsChanges(patch), `myers.ts vs git's patch at ${sha} (${repo})`);
    const step = trackStep(span, changes);
    if (step.touched.length > 0) out.push(sha);
    span = step.parent;
    cur = from;
  }
  return out;
}

describe('property: the tracker lists what git log --first-parent -L lists', () => {
  const REGRESSION_SEEDS = [1, 2, 3, 17, 99, 1234, 31337];
  const base = Number(process.env.LINE_HISTORY_SEED ?? 20261221);
  const seeds = process.env.LINE_HISTORY_SEED ? [base] : [...REGRESSION_SEEDS, ...Array.from({ length: 200 }, (_, i) => base + i)];
  it(`${seeds.length} seeded random histories (merges, renames, sliding edits)`, async () => {
    let compared = 0;
    const one = async (seed: number): Promise<void> => {
      const repo = join(dir, `p${seed}`);
      const g = generate(repo, seed, { merges: true, renames: true });
      const rng = new Rng(seed * 7 + 1);
      const memo = new Map<string, Promise<string>>();
      for (let k = 0; k < 2; k++) {
        const [a, b] = randomRange(rng, g.lines);
        const [want, got] = await Promise.all([gitLineLog(repo, 'main', a, b, g.path), trackWithGit(repo, 'main', a, b, g.path, memo)]);
        assert.deepEqual(got, want, `seed ${seed}, lines ${a}-${b} of ${g.path} (LINE_HISTORY_SEED=${seed})`);
        compared++;
      }
      rmSync(repo, { recursive: true, force: true });
    };
    for (let i = 0; i < seeds.length; i += 8) await Promise.all(seeds.slice(i, i + 8).map(one));
    assert.equal(compared, seeds.length * 2);
  });
});
