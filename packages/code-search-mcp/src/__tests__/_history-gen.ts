/**
 * Random small git histories of one file for the line-history tests, written
 * with one `git fast-import` (seeded, so a failing seed replays): edits that
 * slide (repeated lines), a last line without a newline, commits that only
 * touch another file, renames with and without edits, and merges whose result
 * is the branch's version, the main line's, or the branch's with one more
 * edit. Then `git log --first-parent -L` gives the answer to compare with.
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** git, asynchronously (so several cases can run at once). */
export const gitAsync = async (cwd: string, ...a: string[]): Promise<string> =>
  (await execFileP('git', a, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0 || 1; }
  next(): number {
    // mulberry32
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number { return Math.floor(this.next() * n); }
  pick<T>(a: T[]): T { return a[this.int(a.length)]; }
}

const ALPHA = ['', '{', '}', '  x();', '  y();', 'if (a) {', '    z();', 'end', 'return;', '// note'];

interface FileState { lines: string[]; eol: boolean }

export interface Generated { path: string; lines: number; commits: number }

export const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }).toString();

/** Build a random history in a new repository at `dir` (branch main, checked out). */
export function generate(dir: string, seed: number, opts: { merges?: boolean; renames?: boolean; steps?: number } = {}): Generated {
  const rng = new Rng(seed);
  let unique = 0;
  const randomLines = (k: number): string[] => Array.from({ length: k }, () => (rng.next() < 0.7 ? rng.pick(ALPHA) : `line ${++unique}`));
  const edit = (f: FileState): FileState => {
    const lines = [...f.lines];
    const ops = 1 + rng.int(3);
    for (let o = 0; o < ops; o++) {
      const r = rng.next();
      const at = rng.int(lines.length + 1);
      if (r < 0.4) lines.splice(at, 0, ...randomLines(1 + rng.int(4)));
      else if (r < 0.7 && lines.length > 1) lines.splice(Math.min(at, lines.length - 1), 1 + rng.int(Math.min(3, lines.length - 1)));
      else lines.splice(Math.min(at, lines.length - 1), 1 + rng.int(2), ...randomLines(1 + rng.int(3)));
    }
    if (lines.length === 0) lines.push(...randomLines(1));
    return { lines, eol: rng.next() < 0.1 ? !f.eol : f.eol };
  };
  const text = (f: FileState): string => f.lines.join('\n') + (f.eol ? '\n' : '');

  let script = '';
  let mark = 0;
  let time = 1_700_000_000;
  const data = (s: string): string => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const commit = (branch: string, from: number | null, merge: number | null, files: Record<string, string | null>, msg: string): number => {
    mark++;
    time += 60;
    script += `commit refs/heads/${branch}\nmark :${mark}\nauthor Author ${rng.int(5)} <a@example.com> ${time} +0000\ncommitter Committer <c@example.com> ${time} +0000\n${data(msg)}`;
    if (from !== null) script += `from :${from}\n`;
    if (merge !== null) script += `merge :${merge}\n`;
    for (const [p, t] of Object.entries(files)) script += t === null ? `D ${p}\n` : `M 100644 inline ${p}\n${data(t)}`;
    return mark;
  };

  let path = 'src/f.txt';
  let file: FileState = { lines: randomLines(5 + rng.int(15)), eol: true };
  let other = 0;
  let tip = commit('main', null, null, { [path]: text(file), 'other.txt': 'other 0\n' }, 'add the file');
  let commits = 1;
  const steps = opts.steps ?? 4 + rng.int(9);
  for (let s = 0; s < steps; s++) {
    const r = rng.next();
    if (r < 0.6 || (!opts.merges && !opts.renames && r >= 0.75)) {
      file = edit(file);
      tip = commit('main', tip, null, { [path]: text(file) }, `edit ${s}`);
    } else if (r < 0.7 && opts.renames) {
      const to = `src/g${s}.txt`;
      if (rng.next() < 0.5 && file.lines.length >= 8) {
        const lines = [...file.lines];
        lines.splice(rng.int(lines.length), 1, `line ${++unique}`);
        file = { lines, eol: file.eol };
      }
      tip = commit('main', tip, null, { [path]: null, [to]: text(file) }, `rename to ${to}`);
      path = to;
    } else if (r < 0.75) {
      tip = commit('main', tip, null, { 'other.txt': `other ${++other}\n` }, `other ${s}`);
    } else if (opts.merges) {
      let side = file;
      let sideTip = tip;
      const sideCommits = 1 + rng.int(2);
      for (let k = 0; k < sideCommits; k++) {
        side = edit(side);
        sideTip = commit(`side${s}`, k === 0 ? tip : null, null, { [path]: text(side) }, `side ${s}.${k}`);
        commits++;
      }
      if (rng.next() < 0.5) {
        file = edit(file);
        tip = commit('main', tip, null, { [path]: text(file) }, `main during ${s}`);
        commits++;
      }
      const v = rng.next();
      const result = v < 0.5 ? side : v < 0.7 ? file : edit(side);
      file = result;
      tip = commit('main', tip, sideTip, { [path]: text(result) }, `merge side${s}`);
    } else {
      file = edit(file);
      tip = commit('main', tip, null, { [path]: text(file) }, `edit ${s}`);
    }
    commits++;
  }
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: script, stdio: ['pipe', 'pipe', 'pipe'] });
  git(dir, 'checkout', '-q', '-f', 'main');
  const t = text(file);
  return { path, lines: t === '' ? 0 : t.split('\n').length - (t.endsWith('\n') ? 1 : 0), commits };
}

/** SHAs `git log --first-parent -L a,b:path` lists from `start`, newest first. */
export async function gitLineLog(dir: string, start: string, a: number, b: number, path: string): Promise<string[]> {
  return (await gitAsync(dir, 'log', '--first-parent', `-L${a},${b}:${path}`, '--format=%H', '-s', start)).split('\n').filter((l) => /^[0-9a-f]{40}$/.test(l));
}

/** A random range of a file of `lines` lines (1-based, inclusive), short ones more likely. */
export function randomRange(rng: Rng, lines: number): [number, number] {
  const a = 1 + rng.int(lines);
  const len = rng.next() < 0.3 ? 1 : 1 + rng.int(6);
  return [a, Math.min(lines, a + len - 1)];
}
