/**
 * index-status.ts: how index runs are recorded in the status. A run that
 * changed nothing only updates lastChecked; a changing run adds one update;
 * failures are kept (last 20) and never pushed out by successes; there is no
 * history and no 'start' entry; the status JSON carries the new fields.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { newIndexingState, parseRunSummary, quarantineMessage, recordRunFailure, recordRunSuccess } from '../index-status.js';

// The line knowledge-core logs at the end of every embed (logRunSummary).
const line = (changed: number, written: number, deleted: number, tail = '; side run') =>
  `index run acme: 3.2s; changed repos ${changed}; rows written ${written}, deleted ${deleted}; optimize no; rewrote 0.000 GB; generation bumps 1${tail}`;

/** What trackedIndex does for a run that logged `summaryLine` (if any) and ended well. */
const succeed = (s: ReturnType<typeof newIndexingState>, summaryLine: string | null, label = 'index-on-change') =>
  recordRunSuccess(s, summaryLine ? parseRunSummary(summaryLine) : null, { label, durationMs: 1234 });

describe('parseRunSummary', () => {
  it('reads side run, fold-in and full run lines; other lines are null', () => {
    assert.deepEqual(parseRunSummary(line(2, 40, 5)), { changedRepos: 2, rowsWritten: 40, rowsDeleted: 5, kind: 'side run', quarantined: 0 });
    assert.equal(parseRunSummary(line(1, 0, 0, '; fold-in (window)'))!.kind, 'fold-in (window)');
    assert.equal(parseRunSummary(line(1, 7, 0, ''))!.kind, 'full run');
    assert.deepEqual(parseRunSummary(line(3, 9, 0, '; side run; quarantined 2')), { changedRepos: 3, rowsWritten: 9, rowsDeleted: 0, kind: 'side run', quarantined: 2 });
    assert.equal(parseRunSummary('Discovered 12 repos'), null);
    assert.equal(parseRunSummary('All repos up to date — nothing to build.'), null);
  });
});

describe('recordRunSuccess', () => {
  it('a run that changed nothing adds no update or failure and bumps the counter', () => {
    const s = newIndexingState();
    succeed(s, line(0, 0, 0));
    succeed(s, null); // "All repos up to date": no summary line at all
    assert.deepEqual(s.updates, []);
    assert.deepEqual(s.failures, []);
    assert.equal(s.lastChecked.noChangeRunsSinceLastUpdate, 2);
    assert.ok(s.lastChecked.at);
  });

  it('a changing run adds one update and resets the counter', () => {
    const s = newIndexingState();
    succeed(s, line(0, 0, 0));
    succeed(s, line(0, 0, 0));
    succeed(s, line(2, 40, 5));
    assert.equal(s.updates.length, 1);
    assert.deepEqual({ ...s.updates[0], at: 'x' }, {
      at: 'x', label: 'index-on-change', kind: 'side run', changedRepos: 2, rowsWritten: 40, rowsDeleted: 5, durationMs: 1234,
    });
    assert.equal(s.lastChecked.noChangeRunsSinceLastUpdate, 0);
    succeed(s, line(0, 0, 0));
    assert.equal(s.lastChecked.noChangeRunsSinceLastUpdate, 1);
    assert.equal(s.updates.length, 1);
  });

  it('rows only deleted, a fold-in with no rows, and a full run each count as a change', () => {
    const s = newIndexingState();
    succeed(s, line(1, 0, 3));
    succeed(s, line(0, 0, 0, '; fold-in (size)'));
    succeed(s, line(4, 900, 0, ''));
    assert.deepEqual(s.updates.map((u) => u.kind), ['side run', 'fold-in (size)', 'full run']);
  });

  it('keeps the last 20 updates', () => {
    const s = newIndexingState();
    for (let i = 1; i <= 25; i++) succeed(s, line(1, i, 0));
    assert.equal(s.updates.length, 20);
    assert.equal(s.updates[0].rowsWritten, 6);
    assert.equal(s.updates[19].rowsWritten, 25);
  });
});

describe('recordRunFailure', () => {
  it('an error adds a failure with its message and duration; no update, counter untouched', () => {
    const s = newIndexingState();
    succeed(s, line(0, 0, 0));
    recordRunFailure(s, 'embedder 502', 900);
    assert.equal(s.failures.length, 1);
    assert.equal(s.failures[0].message, 'embedder 502');
    assert.equal(s.failures[0].durationMs, 900);
    assert.ok(s.failures[0].at);
    assert.equal(s.updates.length, 0);
    assert.equal(s.lastChecked.noChangeRunsSinceLastUpdate, 1);
  });

  it('25 failures keep the last 20', () => {
    const s = newIndexingState();
    for (let i = 1; i <= 25; i++) recordRunFailure(s, `boom ${i}`, i);
    assert.equal(s.failures.length, 20);
    assert.equal(s.failures[0].message, 'boom 6');
    assert.equal(s.failures[19].message, 'boom 25');
  });

  it('failures survive 100 successful runs, changed or not', () => {
    const s = newIndexingState();
    recordRunFailure(s, 'first', 1);
    recordRunFailure(s, 'second', 2);
    for (let i = 0; i < 100; i++) succeed(s, i % 10 === 0 ? line(1, 5, 0) : line(0, 0, 0));
    assert.deepEqual(s.failures.map((f) => f.message), ['first', 'second']);
    assert.equal(s.updates.length, 10);
  });
});

describe('status JSON', () => {
  it('has failures, updates and lastChecked, no history, and no start entries', () => {
    const s = newIndexingState();
    succeed(s, line(1, 5, 0));
    recordRunFailure(s, 'x', 1);
    const json = JSON.parse(JSON.stringify({ ...s, elapsedMs: null }));
    for (const k of ['status', 'phase', 'message', 'percent', 'startedAt', 'error', 'lastSuccess', 'lastDurationMs', 'failures', 'updates', 'lastChecked']) assert.ok(k in json, k);
    assert.ok(!('history' in json));
    assert.deepEqual(Object.keys(json.lastChecked).sort(), ['at', 'noChangeRunsSinceLastUpdate']);
    assert.doesNotMatch(JSON.stringify(json), /started for/);
  });
});

describe('quarantined repos', () => {
  it('a run that set repos aside adds a failure, even when nothing else changed', () => {
    const s = newIndexingState();
    succeed(s, line(1, 0, 0, '; side run; quarantined 1'));
    assert.equal(s.failures.length, 1);
    assert.match(s.failures[0].message, /1 repo\(s\) set aside/);
    assert.equal(s.updates.length, 0);
    assert.equal(s.lastChecked.noChangeRunsSinceLastUpdate, 1);
    succeed(s, line(3, 9, 0, '; side run; quarantined 2'));
    assert.equal(s.failures.length, 2);
    assert.equal(s.updates.length, 1);
    assert.equal(s.updates[0].kind, 'side run');
  });
});

describe('quarantine failure message', () => {
  const q = (repo: string, failures = 1) => ({ repo, reason: `id ${repo}1: column content differs`, failures, lastGoodCommit: 'abcdef0123456789' });
  it('names each repo with its reason, new or repeated, and its served commit', () => {
    const m = quarantineMessage(2, [q('web-dashboard'), q('editor-api', 3)]);
    assert.match(m, /^2 repo\(s\) set aside/);
    assert.match(m, /web-dashboard \(new; at abcdef012345\): id web-dashboard1: column content differs/);
    assert.match(m, /editor-api \(failure 3; at abcdef012345\)/);
  });
  it('lists at most 10 repos, then a count; unknown list points to sideIndex.quarantine', () => {
    const m = quarantineMessage(12, Array.from({ length: 12 }, (_, i) => q(`r${i}`)));
    assert.equal((m.match(/column content differs/g) ?? []).length, 10);
    assert.match(m, /\+2 more in sideIndex\.quarantine$/);
    assert.match(quarantineMessage(1, null), /see sideIndex\.quarantine$/);
  });
  it('recordRunSuccess uses the list when given', () => {
    const s = newIndexingState();
    recordRunSuccess(s, parseRunSummary(line(1, 0, 0, '; side run; quarantined 1')), { label: 'x', durationMs: 1, quarantined: [q('svc')] });
    assert.match(s.failures[0].message, /svc \(new; at abcdef012345\): id svc1: column content differs/);
  });
});
