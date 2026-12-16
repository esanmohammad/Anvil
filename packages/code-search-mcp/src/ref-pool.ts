/**
 * The ref cache for the whole cluster (CODE_SEARCH_WORKERS > 1): the primary
 * owns the one RefCache (single-flight fetches, size and age eviction, leases);
 * a worker asks it for a lease over IPC and gives it back when its call ends.
 * Same pattern as grep-pool.ts. Without cluster mode the RefCache runs in the
 * one process and no IPC is involved.
 *
 * IPC: worker -> primary  csm:ref-acquire {id, root, folder, ref, index}
 *      and csm:ref-release {id} (after the call, or to leave the wait);
 *      primary -> worker  csm:ref-ready {id, target, outcome} and
 *      csm:ref-error {id, code, message}. The primary frees every lease of a
 *      worker that exits. A worker that leaves the wait does not stop the
 *      fetch: it continues, so a retry hits the cache.
 */

import cluster, { type Worker } from 'node:cluster';
import { metrics } from './observability/metrics.js';
import { RefError, type RefErrorCode, type RefLease, type RefOutcome, type RefRequest, type RefStore, type RefTarget } from './ref-cache.js';
import { abortError } from './zoekt/index.js';

interface AcquireMsg { type: 'csm:ref-acquire'; id: number; root: string; folder: string; ref: string; index: boolean; tree?: boolean }
interface ReleaseMsg { type: 'csm:ref-release'; id: number }
interface ReadyMsg { type: 'csm:ref-ready'; id: number; target: RefTarget; outcome?: RefOutcome }
interface ErrorMsg { type: 'csm:ref-error'; id: number; code: RefErrorCode; message: string }

// The callback takes a failed write to a worker that just died (else an unhandled 'error' event).
const send = (w: Worker, msg: ReadyMsg | ErrorMsg): void => {
  try { w.send(msg, undefined, undefined, () => { /* worker gone: its exit frees its leases */ }); } catch { /* same */ }
};

/** Primary: answer the workers' lease requests from `store`. */
export function serveRefPool(store: RefStore): void {
  // Each worker call, waiting or leased, by "<worker id>:<call id>".
  const calls = new Map<string, { leave: AbortController; lease: RefLease | null }>();
  const end = (key: string) => {
    const c = calls.get(key);
    if (!c) return;
    calls.delete(key);
    c.leave.abort(); // leaves the wait if still waiting; the fetch goes on
    c.lease?.release();
  };

  cluster.on('message', (worker: Worker, msg: AcquireMsg | ReleaseMsg) => {
    if (msg?.type === 'csm:ref-release') { end(`${worker.id}:${msg.id}`); return; }
    if (msg?.type !== 'csm:ref-acquire') return;
    const key = `${worker.id}:${msg.id}`;
    const call = { leave: new AbortController(), lease: null as RefLease | null };
    calls.set(key, call);
    store.acquire({ root: msg.root, folder: msg.folder, ref: msg.ref, index: msg.index, tree: msg.tree }, call.leave.signal).then(
      (lease) => {
        if (calls.get(key) !== call) { lease.release(); return; } // the worker left, or exited, meanwhile
        call.lease = lease;
        send(worker, { type: 'csm:ref-ready', id: msg.id, target: lease.target, outcome: lease.outcome });
      },
      (e: unknown) => {
        if (calls.get(key) === call) calls.delete(key);
        if (call.leave.signal.aborted) return; // nobody is waiting for the answer
        const err = e instanceof RefError ? e : new RefError('fetch_failed', `internal error: ${e instanceof Error ? e.message : String(e)}`);
        send(worker, { type: 'csm:ref-error', id: msg.id, code: err.code, message: err.message });
      },
    );
  });
  cluster.on('exit', (worker: Worker) => {
    for (const key of [...calls.keys()]) if (key.startsWith(`${worker.id}:`)) end(key);
  });
}

/** Worker: a RefStore whose leases come from the primary. */
export class WorkerRefStore implements RefStore {
  private seq = 0;
  private readonly pending = new Map<number, { ready: (m: ReadyMsg) => void; error: (m: ErrorMsg) => void }>();

  constructor() {
    process.on('message', (msg: ReadyMsg | ErrorMsg) => {
      if (msg?.type === 'csm:ref-ready') this.pending.get(msg.id)?.ready(msg);
      else if (msg?.type === 'csm:ref-error') this.pending.get(msg.id)?.error(msg);
    });
  }

  async acquire(req: RefRequest, signal?: AbortSignal): Promise<RefLease> {
    if (signal?.aborted) throw abortError(signal);
    if (!process.connected) throw new RefError('fetch_failed', 'the ref cache is not reachable: this worker has lost its primary.');
    const id = ++this.seq;
    const tell = (msg: AcquireMsg | ReleaseMsg) => { if (process.connected) process.send!(msg, undefined, undefined, () => { /* primary gone: this worker exits */ }); };
    const ready = await new Promise<ReadyMsg>((resolve, reject) => {
      const settle = () => { this.pending.delete(id); signal?.removeEventListener('abort', onAbort); };
      const onAbort = () => { settle(); tell({ type: 'csm:ref-release', id }); reject(abortError(signal!)); };
      this.pending.set(id, {
        ready: (m) => { settle(); resolve(m); },
        error: (m) => { settle(); reject(new RefError(m.code, m.message)); },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      tell({ type: 'csm:ref-acquire', id, ...req });
    });
    if (ready.outcome) metrics.queriesTotal.inc({ mode: 'ref_cache', outcome: ready.outcome });
    let released = false;
    return {
      target: ready.target,
      outcome: ready.outcome,
      release: () => {
        if (released) return;
        released = true;
        tell({ type: 'csm:ref-release', id });
      },
    };
  }
}
