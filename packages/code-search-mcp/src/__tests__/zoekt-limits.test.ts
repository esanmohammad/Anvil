/**
 * Pure parts of the result: line text cutting, the fixed order, totals, and
 * applyLimits (maxResults, maxTokens, truncated exactly when more exists),
 * with property tests on random inputs (seed printed on failure; set
 * PROPERTY_SEED to replay one).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LINE_CUT_MARKER, LINE_TEXT_MAX_CHARS, applyLimits, compareFiles, defaultHeadingTokens, lineTokens, totalsOf,
  type GrepFile, type GrepLine, type GrepResult,
} from '../zoekt/index.js';
import { lineText } from '../zoekt/result.js';
import { propertySeed, rng } from './_zoekt.js';

describe('lineText', () => {
  const t = (b: Buffer | string) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b); return lineText(buf, 0, buf.length); };

  it('keeps a short line as is, drops one "\\r" before the end, keeps a BOM', () => {
    assert.deepEqual(t('const x = 1;'), { text: 'const x = 1;', cut: false });
    assert.deepEqual(t('a\r'), { text: 'a', cut: false });
    assert.deepEqual(t('a\r\r'), { text: 'a\r', cut: false });
    assert.deepEqual(t('﻿package x'), { text: '﻿package x', cut: false });
  });

  it('reads invalid UTF-8 as U+FFFD', () => {
    assert.deepEqual(t(Buffer.from([0x61, 0xff, 0x62, 0xe2, 0x82])), { text: 'a�b�', cut: false });
  });

  it(`cuts at ${LINE_TEXT_MAX_CHARS} code points with the marker`, () => {
    assert.deepEqual(t('x'.repeat(LINE_TEXT_MAX_CHARS)), { text: 'x'.repeat(LINE_TEXT_MAX_CHARS), cut: false });
    assert.deepEqual(t('x'.repeat(LINE_TEXT_MAX_CHARS + 1)), { text: 'x'.repeat(LINE_TEXT_MAX_CHARS) + LINE_CUT_MARKER, cut: true });
    // Astral characters count once (two UTF-16 units each).
    const emoji = '😀'.repeat(LINE_TEXT_MAX_CHARS);
    assert.deepEqual(t(emoji), { text: emoji, cut: false });
    assert.deepEqual(t(emoji + 'z'), { text: emoji + LINE_CUT_MARKER, cut: true });
    // Invalid bytes count once each and never split a kept character.
    const bad = Buffer.concat([Buffer.alloc(LINE_TEXT_MAX_CHARS - 1, 0x61), Buffer.from('é'), Buffer.from([0xff, 0xff])]);
    assert.deepEqual(t(bad), { text: 'a'.repeat(LINE_TEXT_MAX_CHARS - 1) + 'é' + LINE_CUT_MARKER, cut: true });
  });

  it('reads only a prefix of a multi-megabyte line', () => {
    const big = Buffer.alloc(8 * 1024 * 1024, 0x61);
    const t0 = process.hrtime.bigint();
    const r = lineText(big, 0, big.length);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(r.cut, true);
    assert.equal(r.text.length, LINE_TEXT_MAX_CHARS + LINE_CUT_MARKER.length);
    assert.ok(ms < 50, `${ms} ms`);
  });
});

// Random results built from plain objects (GrepFile.lines is a plain array here).
function randomResult(rand: () => number): GrepResult {
  const nFiles = Math.floor(rand() * 12);
  const files: GrepFile[] = [];
  for (let i = 0; i < nFiles; i++) {
    const nLines = 1 + Math.floor(rand() * 8);
    const lines: GrepLine[] = [];
    let ln = 1;
    for (let j = 0; j < nLines; j++) {
      ln += 1 + Math.floor(rand() * 5);
      const text = 'y'.repeat(Math.floor(rand() * 120));
      lines.push({ line: ln, text, match: rand() < 0.8 || j === 0, cut: false });
    }
    const matchLines = lines.filter((l) => l.match).map((l) => l.line);
    files.push({ repo: `r${Math.floor(rand() * 3)}`, path: `p${i}.go`, language: 'Go', commit: '', matchCount: matchLines.length + Math.floor(rand() * 3), matchLines, score: 0, lines });
  }
  files.sort(compareFiles);
  return { totals: totalsOf(files), capped: false, maxMatches: 100_000, files, contextLines: 0, languages: [], unknownLanguages: [], elapsedMs: 0 };
}

describe('applyLimits', () => {
  const file = (repo: string, path: string, matchCount: number, nLines: number, score = 0): GrepFile => {
    const lines = Array.from({ length: nLines }, (_, i) => ({ line: i + 1, text: `line ${i + 1}`, match: true, cut: false }));
    return { repo, path, language: '', commit: '', matchCount, matchLines: lines.map((l) => l.line), score, lines };
  };

  it('orders files by Zoekt score, then repo, then path (not by match count)', () => {
    const fs = [file('b', 'x', 1, 1, 5), file('a', 'z', 3, 1, 1), file('a', 'y', 1, 1, 5), file('a', 'x', 1, 1, 1)].sort(compareFiles);
    assert.deepEqual(fs.map((f) => `${f.repo}/${f.path}`), ['a/y', 'b/x', 'a/x', 'a/z']);
    assert.deepEqual(totalsOf(fs), { matches: 6, files: 4, repos: 2 });
  });

  it('cuts at maxResults and keeps the totals', () => {
    const files = [file('a', '1', 3, 2), file('a', '2', 2, 2), file('b', '3', 1, 1)];
    const result = { totals: totalsOf(files), files };
    const p = applyLimits(result, { maxResults: 2, maxTokens: 10_000 });
    assert.equal(p.totals, result.totals);
    assert.equal(p.files.length, 2);
    assert.equal(p.filesOmitted, 1);
    assert.equal(p.truncated, true);
    const all = applyLimits(result, { maxResults: 3, maxTokens: 10_000 });
    assert.equal(all.truncated, false);
    assert.equal(all.filesOmitted, 0);
  });

  it('shows the first file that does not fit with the lines that fit, then stops', () => {
    const files = [file('a', '1', 50, 50), file('a', '2', 1, 1)];
    const budget = defaultHeadingTokens(files[0]) + lineTokens(files[0].lines[0]) * 3 + 1;
    const p = applyLimits({ totals: totalsOf(files), files }, { maxResults: 10, maxTokens: budget });
    assert.equal(p.files.length, 1);
    assert.equal(p.files[0].lines.length, 3);
    assert.equal(p.files[0].linesOmitted, 47);
    assert.equal(p.filesOmitted, 1);
    assert.equal(p.truncated, true);
  });

  it('shows nothing, and says so, when even one heading does not fit', () => {
    const files = [file('a', 'x'.repeat(100), 1, 1)];
    const p = applyLimits({ totals: totalsOf(files), files }, { maxResults: 1, maxTokens: 1 });
    assert.equal(p.files.length, 0);
    assert.equal(p.truncated, true);
    const empty = applyLimits({ totals: totalsOf([]), files: [] }, { maxResults: 1, maxTokens: 1 });
    assert.deepEqual(empty, { totals: { matches: 0, files: 0, repos: 0 }, files: [], filesOmitted: 0, truncated: false });
  });

  it('in "files" mode shows counts only', () => {
    const files = [file('a', '1', 3, 200), file('a', '2', 2, 200)];
    const p = applyLimits({ totals: totalsOf(files), files }, { maxResults: 5, maxTokens: 100, mode: 'files' });
    assert.equal(p.files.length, 2);
    assert.ok(p.files.every((f) => f.lines.length === 0 && f.linesOmitted === 0));
    assert.equal(p.truncated, false);
  });

  it('rejects limits below 1', () => {
    const r = { totals: totalsOf([]), files: [] };
    assert.throws(() => applyLimits(r, { maxResults: 0, maxTokens: 10 }), RangeError);
    assert.throws(() => applyLimits(r, { maxResults: 1, maxTokens: 0 }), RangeError);
  });

  it('property: totals unchanged, a prefix in order, within limits, truncated exactly when more exists, deterministic', () => {
    const seed = propertySeed();
    const rand = rng(seed);
    for (let n = 0; n < 400; n++) {
      const result = randomResult(rand);
      const limits = { maxResults: 1 + Math.floor(rand() * 12), maxTokens: 1 + Math.floor(rand() * 400), mode: rand() < 0.2 ? 'files' as const : 'lines' as const };
      const p = applyLimits(result, limits);
      const at = `seed ${seed}, case ${n}`;
      assert.equal(p.totals, result.totals, at);
      assert.deepEqual(p.totals, totalsOf(result.files), at);
      assert.ok(p.files.length <= limits.maxResults, at);
      p.files.forEach((s, i) => {
        assert.equal(s.file, result.files[i], at);
        if (limits.mode === 'lines') assert.deepEqual(s.lines, s.file.lines.slice(0, s.lines.length), at);
      });
      let used = 0;
      for (const s of p.files) used += defaultHeadingTokens(s.file) + s.lines.reduce((a, l) => a + lineTokens(l), 0);
      assert.ok(used <= limits.maxTokens, at);
      const linesLeft = limits.mode === 'lines' ? p.files.reduce((a, s) => a + s.file.lines.length - s.lines.length, 0) : 0;
      const moreExists = p.files.length < result.files.length || linesLeft > 0;
      assert.equal(p.truncated, moreExists, at);
      assert.equal(p.filesOmitted, result.files.length - p.files.length, at);
      assert.deepEqual(applyLimits(result, limits), p, at);
      // A bigger budget never shows less.
      const q = applyLimits(result, { ...limits, maxTokens: limits.maxTokens + 50 });
      const shown = (x: typeof p) => x.files.reduce((a, s) => a + 1 + s.lines.length, 0);
      assert.ok(shown(q) >= shown(p), at);
    }
  });
});
