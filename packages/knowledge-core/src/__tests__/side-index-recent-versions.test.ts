/**
 * Side index version cleanup: a version a manifest pins
 * is kept until at least 1 h + the measured duration after the manifest that
 * replaced it was published, not only while it is the current or previous
 * manifest. Three publishes within minutes after a quiet period must not
 * delete G's versions 5 minutes after G+1 replaced G.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SideManifest } from '../side-index/manifest.js';
import { cleanupCutoff, liveRecent, nextRecent, pruneVersions } from '../side-index/rollback.js';

const H = 3_600_000;
const iso = (t: number): string => new Date(t).toISOString();
const pv = (version: number, t: number) => ({ version, versionTime: iso(t) });

/** The manifest that replaces `g` at `at`, as the run publishes it. */
function publishNext(g: SideManifest, at: number, measuredMs: number, mainV: number, sideV: number): SideManifest {
  return {
    ...g,
    generation: g.generation + 1,
    publishedAt: iso(at),
    main: { ...pv(mainV, at - 30_000), rows: 1, deletedRows: 0 },
    side: { ...pv(sideV, at - 20_000), rows: 1 },
    prev: { main: g.main, side: g.side },
    recent: nextRecent(g, new Date(at), measuredMs),
  };
}

describe('side index cleanup: versions of replaced manifests', () => {
  it('G stays 1 h + measured after G+1 replaced it, and is prunable after', () => {
    const was = process.env.CODE_SEARCH_LANCE_RETENTION_HOURS;
    delete process.env.CODE_SEARCH_LANCE_RETENTION_HOURS;
    try {
      const t1 = Date.parse('2026-12-13T10:00:00Z');
      const measured = 40_000;
      // G has been the current manifest for 3 h: its versions are 3 h old.
      const G = { format: 1, generation: 7, publishedAt: iso(t1 - 3 * H), main: { ...pv(50, t1 - 3 * H - 60_000), rows: 1, deletedRows: 0 }, side: { ...pv(20, t1 - 3 * H), rows: 1 }, prev: null } as unknown as SideManifest;
      const G1 = publishNext(G, t1, measured, 51, 21);
      const G2 = publishNext(G1, t1 + 5 * 60_000, measured, 52, 22);
      const G3 = publishNext(G2, t1 + 8 * 60_000, measured, 53, 23);
      const gTimes = [Date.parse(G.main.versionTime), Date.parse(G.side.versionTime)];
      const prune = (m: SideManifest, at: number): number => cleanupCutoff(m, new Date(at), measured).getTime();

      // Right after G+1, G+2 and G+3 are published, G's versions are not older than the cutoff.
      for (const [m, at] of [[G1, t1], [G2, t1 + 5 * 60_000], [G3, t1 + 8 * 60_000]] as const) {
        const cutoff = prune(m, at);
        for (const t of gTimes) assert.ok(t >= cutoff, `G's version (${iso(t)}) is older than the cutoff ${iso(cutoff)} at ${iso(at)}`);
      }
      // Until 1 h + measured after G+1's publish, a prune under G+3 still keeps them.
      const edge = t1 + H + measured;
      assert.equal(G3.recent!.length, 3, 'G, G+1 and G+2 are all recent under G+3');
      const keep = cleanupCutoff(G3, new Date(edge), measured).getTime();
      for (const t of gTimes) assert.ok(t >= keep, `G's version is older than the cutoff ${iso(keep)} at G+1 + 1 h + measured`);
      // After it, G is dropped from `recent` and its versions are older than the cutoff (G+1's and G+2's still bind).
      const later = edge + 1_000;
      const G4 = publishNext(G3, later, measured, 54, 24);
      assert.ok(!G4.recent!.some((r) => r.main.version === 50), 'G is dropped from recent once its window is over');
      const gone = cleanupCutoff(G4, new Date(later), measured).getTime();
      for (const t of gTimes) assert.ok(t < gone, `G's version (${iso(t)}) is still protected by the cutoff ${iso(gone)} after its window`);
    } finally {
      if (was === undefined) delete process.env.CODE_SEARCH_LANCE_RETENTION_HOURS; else process.env.CODE_SEARCH_LANCE_RETENTION_HOURS = was;
    }
  });

  it('a manifest written before `recent` existed reads as empty', () => {
    const t = Date.parse('2026-12-13T10:00:00Z');
    const old = { main: pv(5, t - 10 * 60_000), side: pv(5, t - 9 * 60_000), prev: { main: pv(3, t - 30 * 60_000), side: pv(4, t - 40 * 60_000) } } as unknown as SideManifest;
    assert.ok(Number.isFinite(cleanupCutoff(old, new Date(t), 0).getTime()));
    const next = nextRecent(old, new Date(t), 1000);
    assert.equal(next.length, 1);
    assert.equal(next[0].main.version, 5);
  });

  it('a manifest with an unparseable versionTime prunes nothing and warns', async () => {
    const t = Date.parse('2026-12-13T10:00:00Z');
    const m = { main: pv(5, t - 60_000), side: { version: 5, versionTime: 'garbage' }, prev: null } as unknown as SideManifest;
    let optimized = 0;
    const store = { rawTable: () => ({ optimize: async () => { optimized++; } }) } as any;
    const logs: string[] = [];
    await pruneVersions([store, store], m, 0, (l) => logs.push(l));
    assert.equal(optimized, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /cleanup skipped/);
  });

  it('liveRecent: string measuredMs does not concatenate, bad supersededAt is kept, missing measuredMs is 0', () => {
    const t = Date.parse('2026-12-13T10:00:00Z');
    const e = (supersededAt: string, measuredMs?: unknown) => ({ main: pv(1, t), side: pv(1, t), supersededAt, measuredMs }) as any;
    const now = new Date(t + 2 * H);
    // String "5000" would concatenate ("...3600000" + "5000") and keep the entry forever.
    assert.equal(liveRecent([e(iso(t), '5000')], now).length, 0);
    const was = console.error;
    const lines: string[] = [];
    console.error = (l: string) => { lines.push(String(l)); };
    try {
      assert.equal(liveRecent([e('garbage', 0)], now).length, 1);
      assert.equal(liveRecent([e('garbage', 0)], now).length, 1);
    } finally { console.error = was; }
    assert.equal(lines.length, 1, 'an entry kept for its unparseable supersededAt is logged once per process');
    assert.match(lines[0], /unparseable supersededAt/);
    assert.equal(liveRecent([e(iso(t))], new Date(t + H)).length, 1, 'missing measuredMs: still live at supersededAt + 1 h');
    assert.equal(liveRecent([e(iso(t))], new Date(t + H + 1)).length, 0, 'missing measuredMs: expired just after supersededAt + 1 h');
  });
});
