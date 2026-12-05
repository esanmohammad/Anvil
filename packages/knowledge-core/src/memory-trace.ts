/**
 * Run one step of an index run, then log how long it took and the process's
 * resident memory before, after and at its peak (sampled every second), so a
 * run's memory spike can be pinned to the step that causes it.
 */
export async function traceMemory<T>(step: string, log: (msg: string) => void, fn: () => Promise<T>): Promise<T> {
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  const started = Date.now();
  const before = process.memoryUsage.rss();
  let peak = before;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 1_000);
  sampler.unref();
  try {
    return await fn();
  } finally {
    clearInterval(sampler);
    const after = process.memoryUsage.rss();
    peak = Math.max(peak, after);
    log(`memory: ${step} ${((Date.now() - started) / 1000).toFixed(1)}s, rss ${gb(before)} → ${gb(after)} GB, peak ${gb(peak)} GB`);
  }
}
