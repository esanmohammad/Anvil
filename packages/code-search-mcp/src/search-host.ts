/**
 * The search host process (CODE_SEARCH_SEARCH_HOST=1, cluster mode): runs
 * every LanceDB read of the search workers, so one LanceDB cache serves them
 * all instead of one per worker (knowledge-core startSearchHost). The cluster
 * primary forks it before the workers and restarts it when it exits; workers
 * reach it on a Unix socket. It never writes: index runs stay in their own
 * process (index-child.ts).
 *
 * IPC (advanced serialization): this process says `ready` once it listens;
 * the primary sends one `start` (socket path + storage config); this process
 * answers `listening` (or exits). Then `refresh` (after an index run) and
 * `stats` requests, each answered with the same id.
 */

import { startSearchHost, type KnowledgeConfig, type SearchHost, type SearchHostStats } from '@esankhan3/anvil-knowledge-core';
import { getComponentLogger } from './observability/logger.js';

export type PrimaryToSearchHost =
  | { type: 'start'; socketPath: string; config: KnowledgeConfig; limits: { maxQueries: number; maxVectorQueries: number } }
  | { type: 'refresh'; id: number }
  | { type: 'stats'; id: number };

export type SearchHostToPrimary =
  | { type: 'ready' }
  | { type: 'listening' }
  | { type: 'refreshed'; id: number }
  | { type: 'stats'; id: number; stats: SearchHostStats };

const log = getComponentLogger('search-host');
const send = (msg: SearchHostToPrimary) => { if (process.connected) process.send!(msg); };

let host: SearchHost | undefined;

process.on('message', (msg: PrimaryToSearchHost) => {
  if (msg.type === 'start') {
    startSearchHost({ socketPath: msg.socketPath, config: msg.config, ...msg.limits, log: (m) => log.info(m) }).then(
      (h) => {
        host = h;
        const { queries, vectorQueries } = h.stats().limits;
        log.info(`Search host runs at most ${queries} searches at once, ${vectorQueries} of them vector queries`);
        send({ type: 'listening' });
      },
      (err: unknown) => {
        log.error(`Search host failed to start: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      },
    );
  } else if (msg.type === 'refresh') {
    void (host?.refresh() ?? Promise.resolve()).finally(() => send({ type: 'refreshed', id: msg.id }));
  } else if (msg.type === 'stats' && host) {
    send({ type: 'stats', id: msg.id, stats: host.stats() });
  }
});
// IPC messages that arrive before a listener exists are dropped, and the
// imports above load first, so the primary waits for this before `start`.
send({ type: 'ready' });

/** Close the socket (removing its file), then exit. */
const stop = (code: number) => {
  void (host?.close() ?? Promise.resolve()).finally(() => process.exit(code));
};
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
// The primary went away: no workers will connect.
process.on('disconnect', () => stop(0));
