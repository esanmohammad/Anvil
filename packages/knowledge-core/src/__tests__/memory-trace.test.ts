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
    // RSS is stubbed: real allocations are unreliable under a loaded suite
    // (macOS compresses untouched-pattern pages out of RSS).
    const lines: string[] = [];
    const GB = 1024 ** 3;
    const real = process.memoryUsage.rss;
    let rss = GB;
    let sampledHigh = false;
    process.memoryUsage.rss = () => { if (rss > GB) sampledHigh = true; return rss; };
    try {
      await traceMemory('step', (m) => lines.push(m), async () => {
        rss = 1.5 * GB;
        sampledHigh = false;
        for (let i = 0; i < 100 && !sampledHigh; i++) await new Promise((r) => setTimeout(r, 50)); // held until the sampler sees it (≤ 5 s)
        rss = GB;
      });
    } finally {
      process.memoryUsage.rss = real;
    }
    assert.match(lines[0], /rss 1\.0 → 1\.0 GB, peak 1\.5 GB$/);
  });
});
