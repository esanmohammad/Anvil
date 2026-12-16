/**
 * Side index scheduling and settings: window
 * parsing (UTC, crossing midnight, empty), which run folds in and which may
 * retrain or recalibrate, the scheduler predicate, and the status block.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideFold, getBlobStore, nextWindowStart, parseFoldWindow, sideIndexFoldDue, sideIndexStatus,
  windowStartAt, writeSideManifest,
} from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '@esankhan3/anvil-knowledge-core';

const at = (s: string): Date => new Date(`${s}Z`);
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

describe('fold window parsing', () => {
  it('parses HH:MM-HH:MM in minutes after 00:00 UTC; empty is no window', () => {
    assert.deepEqual(parseFoldWindow('21:00-01:00'), { start: 1260, end: 60 });
    assert.deepEqual(parseFoldWindow(' 3:30-13:30 '), { start: 210, end: 810 });
    assert.equal(parseFoldWindow(''), null);
    assert.equal(parseFoldWindow(undefined), null);
  });
  for (const bad of ['21-01', '24:00-01:00', '21:60-01:00', '21:00', 'x', '21:00-01:00-02:00']) {
    it(`rejects '${bad}'`, () => assert.throws(() => parseFoldWindow(bad), /not HH:MM-HH:MM/));
  }
});

describe('windowStartAt and nextWindowStart (UTC, no DST)', () => {
  const night = parseFoldWindow('21:00-01:00')!;
  it('a window that crosses midnight starts the evening before when now is after midnight', () => {
    assert.equal(iso(windowStartAt(night, at('2026-12-12T21:00:00'))), '2026-12-12T21:00:00.000Z');
    assert.equal(iso(windowStartAt(night, at('2026-12-12T23:59:59'))), '2026-12-12T21:00:00.000Z');
    assert.equal(iso(windowStartAt(night, at('2026-12-13T00:00:00'))), '2026-12-12T21:00:00.000Z');
    assert.equal(iso(windowStartAt(night, at('2026-12-13T00:59:59'))), '2026-12-12T21:00:00.000Z');
  });
  it('is null just outside it, at the end minute and just before the start', () => {
    assert.equal(windowStartAt(night, at('2026-12-13T01:00:00')), null);
    assert.equal(windowStartAt(night, at('2026-12-13T20:59:59')), null);
  });
  it('a same-day window', () => {
    const day = parseFoldWindow('03:30-13:30')!;
    assert.equal(iso(windowStartAt(day, at('2026-12-12T03:30:00'))), '2026-12-12T03:30:00.000Z');
    assert.equal(windowStartAt(day, at('2026-12-12T13:30:00')), null);
    assert.equal(windowStartAt(day, at('2026-12-12T03:29:59')), null);
  });
  it('across a month and a year end', () => {
    assert.equal(iso(windowStartAt(night, at('2027-01-01T00:30:00'))), '2026-12-31T21:00:00.000Z');
  });
  it('equal ends mean all day: always inside, the occurrence starts at that time', () => {
    const all = parseFoldWindow('06:00-06:00')!;
    assert.equal(iso(windowStartAt(all, at('2026-12-12T05:59:00'))), '2026-12-11T06:00:00.000Z');
    assert.equal(iso(windowStartAt(all, at('2026-12-12T06:00:00'))), '2026-12-12T06:00:00.000Z');
  });
  it('nextWindowStart is the first start strictly after now', () => {
    assert.equal(iso(nextWindowStart(night, at('2026-12-12T10:00:00'))), '2026-12-12T21:00:00.000Z');
    assert.equal(iso(nextWindowStart(night, at('2026-12-12T21:00:00'))), '2026-12-13T21:00:00.000Z');
    assert.equal(iso(nextWindowStart(night, at('2026-12-12T23:00:00'))), '2026-12-13T21:00:00.000Z');
    assert.equal(iso(nextWindowStart(night, at('2026-12-31T22:00:00'))), '2027-01-01T21:00:00.000Z');
  });
});

function manifest(over: { side?: number; deleted?: number; mainRows?: number; lastFoldAt?: string | null; vector?: SideManifest['vectorIndex'] } = {}): SideManifest {
  const v = { version: 1, versionTime: '2026-12-12T00:00:00.000Z' };
  return {
    format: 1, generation: 7, publishedAt: '2026-12-12T10:00:00.000Z',
    main: { ...v, rows: over.mainRows ?? 1000, deletedRows: over.deleted ?? 0 },
    side: { ...v, rows: over.side ?? 0 },
    prev: null, commits: {}, foldEpoch: 3, lastFoldAt: over.lastFoldAt ?? null,
    vectorIndex: over.vector ?? null, blocked: {},
  };
}

describe('decideFold: which run folds in and may go heavy', () => {
  const env = { CODE_SEARCH_SIDE_MAX_ROWS: '100' } as NodeJS.ProcessEnv;
  const inWindow = at('2026-12-12T22:00:00');
  const outside = at('2026-12-12T12:00:00');

  it('window: folds once per window when the side has rows, and the run is heavy', () => {
    assert.deepEqual(decideFold(manifest({ side: 5 }), inWindow, env), { fold: true, heavy: true, reason: 'window' });
    assert.equal(decideFold(manifest({ side: 0 }), inWindow, env).fold, false, 'nothing in the side');
    const done = manifest({ side: 5, lastFoldAt: '2026-12-12T21:30:00.000Z' });
    assert.equal(decideFold(done, inWindow, env).fold, false, 'already folded in this window');
    const yesterday = manifest({ side: 5, lastFoldAt: '2026-12-11T22:00:00.000Z' });
    assert.equal(decideFold(yesterday, inWindow, env).fold, true, 'yesterday does not count');
    // After midnight the same window occurrence still counts as folded.
    assert.equal(decideFold(done, at('2026-12-13T00:30:00'), env).fold, false);
  });
  it('outside the window nothing folds below the size limit', () => {
    assert.deepEqual(decideFold(manifest({ side: 99 }), outside, env), { fold: false, heavy: false, reason: null });
  });
  it('size: folds at any hour, not heavy outside the heavy window', () => {
    assert.deepEqual(decideFold(manifest({ side: 100 }), outside, env), { fold: true, heavy: false, reason: 'size' });
    assert.deepEqual(decideFold(manifest({ side: 100, lastFoldAt: '2026-12-12T21:30:00.000Z' }), inWindow, env),
      { fold: true, heavy: true, reason: 'size' });
  });
  it('size trigger off: waits for the window', () => {
    const off = { ...env, CODE_SEARCH_FOLD_SIZE_TRIGGER: '0' };
    assert.equal(decideFold(manifest({ side: 500 }), outside, off).fold, false);
    assert.deepEqual(decideFold(manifest({ side: 500 }), inWindow, off), { fold: true, heavy: true, reason: 'window' });
  });
  it('main deletions at 5% fold at the next window only', () => {
    const m = manifest({ side: 0, deleted: 50, mainRows: 1000 });
    assert.deepEqual(decideFold(m, inWindow, env), { fold: true, heavy: true, reason: 'deletions' });
    assert.equal(decideFold(m, outside, env).fold, false);
    assert.equal(decideFold(manifest({ side: 0, deleted: 49, mainRows: 1000 }), inWindow, env).fold, false);
  });
  it('an empty window setting: no window fold-in, no heavy run; size still folds', () => {
    const none = { ...env, CODE_SEARCH_FOLD_WINDOW: '' };
    assert.deepEqual(decideFold(manifest({ side: 5 }), inWindow, none), { fold: false, heavy: false, reason: null });
    assert.deepEqual(decideFold(manifest({ side: 100 }), inWindow, none), { fold: true, heavy: false, reason: 'size' });
  });
  it('the heavy window is its own setting, defaulting to the fold window', () => {
    const e = { ...env, CODE_SEARCH_FOLD_WINDOW: '21:00-01:00', CODE_SEARCH_FOLD_HEAVY_WINDOW: '23:00-00:30' };
    assert.deepEqual(decideFold(manifest({ side: 5 }), at('2026-12-12T22:00:00'), e), { fold: true, heavy: false, reason: 'window' });
    assert.equal(decideFold(manifest({ side: 5 }), at('2026-12-12T23:10:00'), e).heavy, true);
    assert.equal(decideFold(manifest({ side: 100 }), outside, { ...env, CODE_SEARCH_FOLD_HEAVY_WINDOW: '' }).heavy, false);
  });
  it('defaults: 21:00-01:00 UTC and 10,000 rows', () => {
    assert.equal(decideFold(manifest({ side: 5 }), inWindow, {}).reason, 'window');
    assert.equal(decideFold(manifest({ side: 9_999 }), outside, {}).fold, false);
    assert.equal(decideFold(manifest({ side: 10_000 }), outside, {}).reason, 'size');
  });
});

describe('sideIndexFoldDue and sideIndexStatus', () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  const KEYS = ['CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SIDE_INDEX', 'CODE_SEARCH_SIDE_MAX_ROWS', 'CODE_SEARCH_FOLD_WINDOW', 'CODE_SEARCH_FOLD_HEAVY_WINDOW', 'CODE_SEARCH_FOLD_SIZE_TRIGGER'];
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    dir = mkdtempSync(join(tmpdir(), 'side-sched-'));
    process.env.CODE_SEARCH_DATA_DIR = dir;
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(dir, { recursive: true, force: true });
  });

  it('flag off: never due, no status block, nothing read', async () => {
    await writeSideManifest(getBlobStore('p1'), manifest({ side: 99_999 }));
    assert.equal(await sideIndexFoldDue('p1', undefined, at('2026-12-12T22:00:00')), false);
    assert.equal(await sideIndexStatus('p1', undefined, at('2026-12-12T22:00:00')), null);
  });
  it('flag on, no manifest yet: due (the first run bootstraps), status says so', async () => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    assert.equal(await sideIndexFoldDue('p2', undefined, at('2026-12-12T12:00:00')), true);
    const s = await sideIndexStatus('p2', undefined, at('2026-12-12T12:00:00'));
    assert.deepEqual(s, {
      enabled: true, manifest: false, sideMaxRows: 10_000, foldWindow: '21:00-01:00', heavyWindow: '21:00-01:00',
      inFoldWindow: false, inHeavyWindow: false, nextFoldWindow: '2026-12-12T21:00:00.000Z',
      quarantinedRepos: 0, quarantine: [],
    });
  });
  it('flag on with a manifest: due follows decideFold', async () => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    await writeSideManifest(getBlobStore('p3'), manifest({ side: 5 }));
    assert.equal(await sideIndexFoldDue('p3', undefined, at('2026-12-12T12:00:00')), false);
    assert.equal(await sideIndexFoldDue('p3', undefined, at('2026-12-12T22:00:00')), true);
  });
  it('status snapshot: generation, rows, last fold, next window, retrain and recalibration deferred', async () => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    process.env.CODE_SEARCH_SIDE_MAX_ROWS = '20000';
    const vector = { retrainDeferredSince: '2026-12-11T09:00:00.000Z', calibrationDeferredSince: '2026-12-12T08:00:00.000Z' } as SideManifest['vectorIndex'];
    await writeSideManifest(getBlobStore('p4'), manifest({ side: 123, deleted: 7, mainRows: 2000, lastFoldAt: '2026-12-11T22:10:00.000Z', vector }));
    const s = await sideIndexStatus('p4', undefined, at('2026-12-12T12:00:00'));
    assert.deepEqual(s, {
      enabled: true, manifest: true, generation: 7, foldEpoch: 3, publishedAt: '2026-12-12T10:00:00.000Z',
      sideRows: 123, sideMaxRows: 20_000, mainRows: 2000, mainDeletedRows: 7, lastFoldAt: '2026-12-11T22:10:00.000Z',
      foldWindow: '21:00-01:00', heavyWindow: '21:00-01:00', inFoldWindow: false, inHeavyWindow: false,
      nextFoldWindow: '2026-12-12T21:00:00.000Z', foldDue: null,
      retrainDue: true, retrainDeferredSince: '2026-12-11T09:00:00.000Z',
      calibrationDue: true, calibrationDeferredSince: '2026-12-12T08:00:00.000Z',
      quarantinedRepos: 0, quarantine: [],
    });
    const inside = await sideIndexStatus('p4', undefined, at('2026-12-12T22:00:00')) as { inFoldWindow: boolean; inHeavyWindow: boolean; foldDue: string | null };
    assert.equal(inside.inFoldWindow, true);
    assert.equal(inside.inHeavyWindow, true);
    assert.equal(inside.foldDue, 'window');
  });
  it('a bad window setting is reported in the status, not thrown', async () => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    process.env.CODE_SEARCH_FOLD_WINDOW = 'nope';
    const s = await sideIndexStatus('p5', undefined, at('2026-12-12T12:00:00')) as { enabled: boolean; error?: string };
    assert.equal(s.enabled, true);
    assert.match(s.error ?? '', /not HH:MM-HH:MM/);
  });
});
