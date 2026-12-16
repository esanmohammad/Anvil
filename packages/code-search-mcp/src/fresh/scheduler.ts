/**
 * Index on change, CODE_SEARCH_INDEX_ON_CHANGE_MINUTES set:
 * a tick every 15 s starts an index run when a clone changed since the last
 * run started (dirty), the index is ready, no run is going, the interval has
 * passed since this scheduler's last start, and the first delay has passed
 * since the server became ready. Any run start clears dirty (the sync's POST
 * /index included); a swap during a run sets it again, and a failed run sets it
 * again, so a change is never lost.
 *
 * With the side index on (`foldDue` given), a run also starts when a fold-in is
 * due (window, size, deletions), merges or not. `foldDue` is asked at most once
 * at a time, only when a run could start, and its answer is used at the next tick.
 */

export interface SchedulerOptions {
  /** Least time between two starts. */
  intervalMs: number;
  /** Earliest first start after the server is ready. */
  firstDelayMs: number;
  isReady: () => boolean;
  isIdle: () => boolean;
  /** Starts a run; resolves when it ends. Rejects with { status: 409 } when another run got there first. */
  startRun: () => Promise<void>;
  /** Side index only: is a fold-in due now? (KC sideIndexFoldDue.) */
  foldDue?: () => Promise<boolean>;
  now?: () => number;
  tickMs?: number;
  log?: (line: string) => void;
}

export class IndexScheduler {
  dirty = false;
  lastRunStart: number | null = null;
  readyAt: number | null = null;
  private foldPending = false;
  private foldCheck: Promise<void> | null = null;
  private runs = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: SchedulerOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((line) => console.error(line));
  }

  /** A clone changed. */
  markDirty(): void { this.dirty = true; }

  /** Any index run started (it reads every clone as they are now). */
  onRunStart(): void { this.dirty = false; this.foldPending = false; this.runs++; }

  /** Any index run ended; a failed one leaves the change to the next run. */
  onRunEnd(ok: boolean): void { if (!ok) this.dirty = true; }

  start(): void {
    if (this.timer) return;
    this.log(`[index-on-change] runs at most every ${Math.round(this.o.intervalMs / 60_000)} min when a clone changed (first after ${Math.round(this.o.firstDelayMs / 1000)} s of readiness)`);
    this.timer = setInterval(() => { this.tick(); }, this.o.tickMs ?? 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Ask `foldDue` (one question at a time); a "yes" lets the next tick start a run, unless a run started meanwhile. */
  private checkFold(): void {
    if (this.foldCheck) return;
    const runs = this.runs;
    this.foldCheck = this.o.foldDue!().then(
      (due) => { if (due && runs === this.runs) this.foldPending = true; },
      (err: Error) => this.log(`[index-on-change] fold-in check failed: ${err?.message ?? String(err)}`),
    ).finally(() => { this.foldCheck = null; });
  }

  /** One check; true when it started a run. */
  tick(): boolean {
    const now = this.now();
    if (!this.o.isReady()) return false;
    this.readyAt ??= now;
    if (!this.o.isIdle() || (!this.dirty && !this.o.foldDue)) return false;
    if (now - this.readyAt < this.o.firstDelayMs) return false;
    if (this.lastRunStart !== null && now - this.lastRunStart < this.o.intervalMs) return false;
    if (!this.dirty && !this.foldPending) { this.checkFold(); return false; }
    const previous = this.lastRunStart;
    this.lastRunStart = now;
    this.o.startRun().catch((err: { status?: number; message?: string }) => {
      if (err?.status === 409) {
        // Another run got there first (it cleared dirty when it started): ours did not start, so it does not count.
        this.lastRunStart = previous;
        return;
      }
      this.dirty = true;
      this.log(`[index-on-change] run failed: ${err?.message ?? String(err)}; the next one waits one interval`);
    });
    return true;
  }
}

/** The scheduler's settings from the environment; null when CODE_SEARCH_INDEX_ON_CHANGE_MINUTES is unset or not a positive number. */
export function schedulerSettings(env: NodeJS.ProcessEnv = process.env): { intervalMs: number; firstDelayMs: number } | null {
  const minutes = Number(env.CODE_SEARCH_INDEX_ON_CHANGE_MINUTES);
  if (!env.CODE_SEARCH_INDEX_ON_CHANGE_MINUTES || !Number.isFinite(minutes) || minutes <= 0) return null;
  const intervalMs = minutes * 60_000;
  const first = Number(env.CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S);
  const firstDelayMs = env.CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S && Number.isFinite(first) && first >= 0 ? first * 1000 : intervalMs;
  return { intervalMs, firstDelayMs };
}
