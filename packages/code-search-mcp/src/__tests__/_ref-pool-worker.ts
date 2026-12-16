/**
 * Worker half of the ref-pool test (ref-cache.test.ts, "ref-pool"): runs a
 * WorkerRefStore and does what the test primary tells it over IPC
 * (test:acquire / test:release / test:abort), answering test:result.
 */

import { WorkerRefStore } from '../ref-pool.js';
import type { RefLease } from '../ref-cache.js';

const store = new WorkerRefStore();
const leases = new Map<number, RefLease>();
const controllers = new Map<number, AbortController>();

process.on('message', async (m: { type: string; n: number; req?: { root: string; folder: string; ref: string; index: boolean; tree?: boolean } }) => {
  if (m?.type === 'test:acquire') {
    const ctl = new AbortController();
    controllers.set(m.n, ctl);
    try {
      const lease = await store.acquire(m.req!, ctl.signal);
      leases.set(m.n, lease);
      process.send!({ type: 'test:result', n: m.n, ok: true, target: lease.target, outcome: lease.outcome });
    } catch (e) {
      const err = e as Error & { code?: string };
      process.send!({ type: 'test:result', n: m.n, ok: false, name: err.name, code: err.code, message: err.message });
    }
  } else if (m?.type === 'test:release') {
    leases.get(m.n)?.release();
    leases.get(m.n)?.release(); // idempotent
    process.send!({ type: 'test:released', n: m.n });
  } else if (m?.type === 'test:abort') {
    controllers.get(m.n)?.abort();
  }
});
process.send!({ type: 'test:online' });
