/**
 * One index run in its own process. The cluster primary forks this for every
 * run (startup index, POST /index, scheduled reindex), so the run's CPU and
 * memory never land on the primary: the primary keeps handing connections to
 * its workers, and if the run is killed (say, out of memory) only this process
 * dies; the workers keep serving and the next run retries.
 *
 * IPC (advanced serialization): this process says `ready` once it listens;
 * the parent then sends one `run` message; this process answers with
 * `progress` / `detail` messages, then one `done` or `error`, and exits.
 */

import { writeFileSync } from 'node:fs';
import { indexFromPath, type KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';

type IndexOpts = NonNullable<Parameters<typeof indexFromPath>[2]>;
type IndexProgress = Parameters<NonNullable<IndexOpts['onDetailedProgress']>>[0];

export interface IndexChildRun {
  type: 'run';
  project: string;
  dirPath: string;
  force?: boolean;
  config?: KnowledgeConfig;
  freshCalibration?: boolean;
}

export type IndexChildMessage =
  | { type: 'ready' }
  | { type: 'progress'; message: string }
  | { type: 'detail'; progress: IndexProgress }
  | { type: 'done'; stats: Awaited<ReturnType<typeof indexFromPath>> }
  | { type: 'error'; error: string; stack?: string };

const send = (msg: IndexChildMessage, then?: () => void) => process.send!(msg, then);

// First in line for the out-of-memory killer: when memory runs out, the
// kernel kills this run, never a search worker or the primary. Raising its
// own score needs no privilege; /proc exists on Linux only.
try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }

process.once('message', (run: IndexChildRun) => {
  indexFromPath(run.project, run.dirPath, {
    force: run.force,
    config: run.config,
    freshCalibration: run.freshCalibration,
    onProgress: (message) => send({ type: 'progress', message }),
    onDetailedProgress: (progress) => send({ type: 'detail', progress }),
  }).then(
    (stats) => send({ type: 'done', stats }, () => process.exit(0)),
    (err: unknown) => send(
      { type: 'error', error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined },
      () => process.exit(1),
    ),
  );
});
// IPC messages that arrive before a listener exists are dropped, and the
// imports above load first, so the parent waits for this before sending `run`.
send({ type: 'ready' });

// The primary went away: nobody is waiting for this run.
process.on('disconnect', () => process.exit(1));
