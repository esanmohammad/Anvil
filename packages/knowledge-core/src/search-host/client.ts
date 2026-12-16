/**
 * The search host's client side (search-host plan §4.2, §4.5): one persistent
 * Unix-socket connection per process, requests multiplexed on it by id, and
 * `RemoteExecutor`, a TableExecutor whose queries run on the host.
 *
 * Failures: a connection lost mid-request (the host died or is restarting)
 * fails the request with a retryable error, and it is sent once more after
 * reconnecting. Connecting waits for the host, with backoff, at most
 * `connectWaitMs` (10 s), then fails with "search temporarily unavailable".
 * There is no local fallback: if every process opened LanceDB itself when
 * the host is down, memory would multiply just when it ran out.
 */

import { connect, type Socket } from 'node:net';
import { encodeQuerySpec, rowsFromIPC, type IndexInfo, type QuerySpec, type TableExecutor } from '../table-executor.js';
import { FrameDecoder, REQUEST_TIMEOUT_MS, SNAPSHOT_GONE, encodeFrame, type ReplyHeader, type RequestHeader } from './protocol.js';

/** The error a search sees when the host can't be reached, or doesn't
 *  answer, in time. VectorStore's reads let it through: it must not read as
 *  "nothing found". */
export class SearchUnavailableError extends Error {
  constructor(detail: string) {
    super(`search temporarily unavailable (${detail})`);
  }
}

/** The side-index snapshot a read was pinned to is gone: the
 *  host dropped it, or its files were cleaned up. Rebinding the
 *  reader to the current generation and running the whole search again is
 *  the cure, never resending the request. A SearchUnavailableError, so no
 *  read turns it into "nothing found". */
export class SnapshotGoneError extends SearchUnavailableError {
  constructor(readonly generation: number | undefined, detail = SNAPSHOT_GONE) {
    super(`${detail}${generation === undefined ? '' : ` (generation ${generation})`}`);
  }
}

/** A failure the same request may not hit again (the connection dropped). */
class RetryableError extends Error {}

interface Pending {
  resolve: (reply: { header: ReplyHeader; body: Buffer }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SearchHostClientOptions {
  /** Longest wait for the host to accept a connection. Default 10 s. */
  connectWaitMs?: number;
  /** Longest wait for a reply. Default 30 s. */
  timeoutMs?: number;
}

export class SearchHostClient {
  private socket?: Socket;
  private connecting?: Promise<Socket>;
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  private readonly connectWaitMs: number;
  private readonly timeoutMs: number;

  constructor(readonly socketPath: string, opts: SearchHostClientOptions = {}) {
    this.connectWaitMs = opts.connectWaitMs ?? 10_000;
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Sends one request; a retryable failure is retried once. */
  async request(header: Omit<RequestHeader, 'id'>, body?: Uint8Array): Promise<{ header: ReplyHeader; body: Buffer }> {
    try {
      return await this.send(header, body);
    } catch (err) {
      if (!(err instanceof RetryableError)) throw err;
      try {
        return await this.send(header, body);
      } catch (again) {
        throw again instanceof RetryableError ? new SearchUnavailableError(again.message) : again;
      }
    }
  }

  private async send(header: Omit<RequestHeader, 'id'>, body?: Uint8Array): Promise<{ header: ReplyHeader; body: Buffer }> {
    const frame = (id: number) => encodeFrame({ ...header, id }, body);
    const socket = await this.connected();
    const id = ++this.seq;
    const bytes = frame(id); // throws (not retryable) for a request over the frame limit
    const reply = await new Promise<{ header: ReplyHeader; body: Buffer }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id);
        reject(new SearchUnavailableError(`search host did not answer within ${Math.round(this.timeoutMs / 1000)}s`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.ref(); // a request in flight keeps the process alive
      socket.write(bytes);
    });
    if (!reply.header.ok) {
      if (reply.header.error === SNAPSHOT_GONE) throw new SnapshotGoneError(header.snapshot);
      const message = `search host: ${reply.header.error ?? 'request failed'}`;
      throw reply.header.retryable ? new RetryableError(message) : new Error(message);
    }
    return reply;
  }

  private settle(id: number): Pending | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (this.pending.size === 0) this.socket?.unref();
    return p;
  }

  /** The open connection, or a new one once the host accepts. */
  private connected(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    this.connecting ??= this.connectWithin(this.connectWaitMs).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connectWithin(ms: number): Promise<Socket> {
    const deadline = Date.now() + ms;
    let delay = 50;
    for (;;) {
      try {
        return this.adopt(await this.connectOnce());
      } catch (err) {
        const left = deadline - Date.now();
        if (left <= 0) throw new SearchUnavailableError(`no search host at ${this.socketPath}: ${(err as Error).message}`);
        await new Promise((r) => setTimeout(r, Math.min(delay, left)));
        delay = Math.min(delay * 2, 1_000);
      }
    }
  }

  private connectOnce(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      socket.once('connect', () => {
        socket.off('error', reject);
        resolve(socket);
      });
      socket.once('error', reject);
    });
  }

  private adopt(socket: Socket): Socket {
    this.socket = socket;
    socket.unref();
    const decoder = new FrameDecoder();
    const lost = (why: string) => {
      if (this.socket === socket) this.socket = undefined;
      socket.destroy();
      for (const id of [...this.pending.keys()]) this.settle(id)?.reject(new RetryableError(why));
    };
    socket.on('data', (chunk: Buffer) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        lost(`bad reply from the search host: ${(err as Error).message}`);
        return;
      }
      for (const { header, body } of frames) {
        const p = this.settle((header as ReplyHeader).id);
        if (p) p.resolve({ header, body });
        // Id 0: the host hangs up on a broken stream and says why.
        else if ((header as ReplyHeader).id === 0) lost(`search host closed the connection: ${(header as ReplyHeader).error}`);
      }
    });
    socket.on('error', () => { /* 'close' follows */ });
    socket.on('close', () => lost('connection to the search host lost'));
    return socket;
  }

  /** Closes the connection; requests in flight fail. */
  close(): void {
    this.socket?.destroy();
  }
}

const clients = new Map<string, SearchHostClient>();

/** The process's client for the host at `socketPath` (one connection). */
export function searchHostClient(socketPath: string): SearchHostClient {
  let client = clients.get(socketPath);
  if (!client) {
    client = new SearchHostClient(socketPath);
    clients.set(socketPath, client);
  }
  return client;
}

/** Runs a project's table reads on the search host; with `snapshot` (side
 *  index), every request reads that generation. */
export class RemoteExecutor implements TableExecutor {
  constructor(private readonly client: SearchHostClient, private readonly project: string, private readonly snapshot?: number) {}

  /** The request header fields every op of this executor carries. */
  private get target(): { project: string; snapshot?: number } {
    return this.snapshot === undefined ? { project: this.project } : { project: this.project, snapshot: this.snapshot };
  }

  async run(spec: QuerySpec): Promise<any[]> {
    const { header, body } = await this.runReply(spec);
    return header.noTable ? [] : rowsFromIPC(body);
  }

  async runArrow(spec: QuerySpec): Promise<Uint8Array> {
    const { header, body } = await this.runReply(spec);
    if (header.noTable) throw new Error(`search host: project "${this.project}" has no table`);
    return body;
  }

  private runReply(spec: QuerySpec) {
    const { spec: wire, body } = encodeQuerySpec(spec);
    return this.client.request({ op: 'run', ...this.target, spec: wire }, body);
  }

  async listIndices(): Promise<IndexInfo[]> {
    const { header } = await this.client.request({ op: 'listIndices', ...this.target });
    return header.noTable ? [] : (header.result as IndexInfo[]);
  }

  /** Throws while the host has no table, so getStats() is null as for a
   *  store with no table. */
  async countRows(): Promise<number> {
    const { header } = await this.client.request({ op: 'countRows', ...this.target });
    if (header.noTable) throw new Error(`search host: project "${this.project}" has no table`);
    return header.result as number;
  }
}
