/**
 * The grep concurrency gate: limit, FIFO queue, "busy" beyond the queue,
 * cancellation while queued and while running, slots handed over.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BusyError, ConcurrencyGate, GrepError } from '../zoekt/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise((r) => setImmediate(r));

describe('ConcurrencyGate', () => {
  it('defaults to 4 running and 16 waiting', () => {
    const g = new ConcurrencyGate();
    assert.equal(g.limit, 4);
    assert.equal(g.queue, 16);
  });

  it('runs at most `limit` at once, queues the next ones in order, and answers busy beyond the queue', async () => {
    const g = new ConcurrencyGate(2, 3);
    const gates = Array.from({ length: 5 }, deferred);
    const started: number[] = [];
    let peak = 0;
    const runs = gates.map((d, i) => g.run(async () => {
      started.push(i);
      peak = Math.max(peak, g.running);
      await d.promise;
      return i;
    }));
    await tick();
    assert.deepEqual(started, [0, 1]);
    assert.equal(g.running, 2);
    assert.equal(g.waiting, 3);
    await assert.rejects(g.run(async () => 99), (e) => e instanceof BusyError && e.code === 'busy');
    gates[1].resolve();
    await tick();
    assert.deepEqual(started, [0, 1, 2], 'the first waiter got the freed slot');
    gates.forEach((d) => d.resolve());
    assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3, 4]);
    assert.equal(peak, 2);
    assert.equal(g.running, 0);
    assert.equal(g.waiting, 0);
  });

  it('frees the slot when the work throws', async () => {
    const g = new ConcurrencyGate(1, 0);
    await assert.rejects(g.run(async () => { throw new Error('boom'); }), /boom/);
    assert.equal(await g.run(async () => 7), 7);
  });

  it('drops a waiting call whose signal fires, without starting it', async () => {
    const g = new ConcurrencyGate(1, 2);
    const hold = deferred();
    const first = g.run(() => hold.promise);
    const ctrl = new AbortController();
    let ran = false;
    const waiting = g.run(async () => { ran = true; }, ctrl.signal);
    await tick();
    assert.equal(g.waiting, 1);
    ctrl.abort();
    await assert.rejects(waiting, (e) => e instanceof GrepError && e.code === 'aborted');
    assert.equal(g.waiting, 0);
    hold.resolve();
    await first;
    assert.equal(ran, false);
    assert.equal(g.running, 0);
  });

  it('passes a GrepError reason through (a timeout while queued)', async () => {
    const g = new ConcurrencyGate(1, 1);
    const hold = deferred();
    const first = g.run(() => hold.promise);
    const ctrl = new AbortController();
    const waiting = g.run(async () => 1, ctrl.signal);
    ctrl.abort(new GrepError('timeout', 'too slow'));
    await assert.rejects(waiting, (e) => e instanceof GrepError && e.code === 'timeout');
    hold.resolve();
    await first;
  });

  it('refuses at once when the signal has already fired', async () => {
    const g = new ConcurrencyGate(1, 1);
    await assert.rejects(g.run(async () => 1, AbortSignal.abort()), (e) => e instanceof GrepError && e.code === 'aborted');
    assert.equal(g.running, 0);
  });

  it('validates its sizes', () => {
    assert.throws(() => new ConcurrencyGate(0, 1), RangeError);
    assert.throws(() => new ConcurrencyGate(1, -1), RangeError);
  });
});
