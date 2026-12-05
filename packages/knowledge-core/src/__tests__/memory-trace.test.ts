/**
 * traceMemory logs one line per step — its time and the process's resident
 * memory before, after and at its peak — so a run's memory spike can be
 * pinned to a step. It passes the step's result or error through.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { traceMemory } from '../memory-trace.js';

describe('traceMemory', () => {
  it('returns the step\'s result and logs its time and memory', async () => {
    const lines: string[] = [];
    const out = await traceMemory('optimize', (m) => lines.push(m), async () => 42);
    assert.equal(out, 42);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^memory: optimize \d+\.\ds, rss \d+\.\d → \d+\.\d GB, peak \d+\.\d GB$/);
  });

  it('logs a step that fails, and rethrows', async () => {
    const lines: string[] = [];
    await assert.rejects(traceMemory('optimize', (m) => lines.push(m), async () => { throw new Error('boom'); }), /boom/);
    assert.equal(lines.length, 1);
  });

  it('the peak covers memory held during the step', async () => {
    const lines: string[] = [];
    let held: Buffer | null = null;
    await traceMemory('step', (m) => lines.push(m), async () => {
      held = Buffer.alloc(512 * 1024 ** 2, 1); // 0.5 GB, touched so it is resident
      await new Promise((r) => setTimeout(r, 1_200));
      held = null;
    });
    const [, before, peak] = /rss (\d+\.\d) → \d+\.\d GB, peak (\d+\.\d) GB/.exec(lines[0])!;
    assert.ok(Number(peak) >= Number(before) + 0.4, lines[0]);
    void held;
  });
});
