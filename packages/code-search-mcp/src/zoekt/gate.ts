/**
 * At most `limit` greps run at once; up to `queue` more wait in order; beyond
 * that a call fails at once with BusyError ("busy, retry"). A waiting call
 * whose signal fires leaves the queue; a running one gets the signal to cancel
 * its work. Separate from the 8 vector-query slots, so greps never take theirs.
 */

import { BusyError, GrepError } from './errors.js';

export const DEFAULT_GREP_CONCURRENCY = 4;
export const DEFAULT_GREP_QUEUE = 16;

export function abortError(signal: AbortSignal): GrepError {
  return signal.reason instanceof GrepError ? signal.reason : new GrepError('aborted', 'The caller cancelled the search');
}

export class ConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<{ start: () => void }> = [];

  constructor(readonly limit = DEFAULT_GREP_CONCURRENCY, readonly queue = DEFAULT_GREP_QUEUE) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be an integer >= 1');
    if (!Number.isInteger(queue) || queue < 0) throw new RangeError('queue must be an integer >= 0');
  }

  /** Calls running now. */
  get running(): number { return this.active; }
  /** Calls waiting for a slot. */
  get waiting(): number { return this.waiters.length; }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortError(signal);
    if (this.active >= this.limit) {
      if (this.waiters.length >= this.queue) throw new BusyError(this.limit, this.queue);
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          start: () => { signal?.removeEventListener('abort', onAbort); resolve(); },
        };
        const onAbort = () => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(abortError(signal!));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(waiter);
      });
      // The slot was handed over by release(): `active` already counts it.
    } else {
      this.active++;
    }
    try {
      if (signal?.aborted) throw abortError(signal);
      return await fn();
    } finally {
      this.release();
    }
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next.start(); // hand the slot over
    else this.active--;
  }
}
