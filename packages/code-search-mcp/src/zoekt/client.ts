/**
 * gRPC client for zoekt-webserver (zoekt.webserver.v1.WebserverService), on
 * @grpc/grpc-js with the codec in proto.ts. One channel, reused; when a call
 * finds the server unreachable the channel is replaced, so the first call
 * after zoekt-webserver restarts connects at once instead of waiting out
 * grpc-js's reconnect backoff.
 */

import { Client, credentials, Metadata, status, type ServiceError } from '@grpc/grpc-js';
import { GrepError, GrepTimeoutError } from './errors.js';
import { abortError } from './gate.js';

export const DEFAULT_ZOEKT_ADDR = '127.0.0.1:6070';
/**
 * Bytes of one Zoekt answer the client accepts at most
 * (CODE_SEARCH_GREP_MAX_REPLY_BYTES): 128 MiB. Measured on a large multi-repo index:
 * ordinary answers stay within a few MB (contextLines 5 included), whole-file
 * regexes reach hundreds of MB. Above the
 * match cap Zoekt returns only the files to show (ZoektGrep.search maxFiles):
 * under 10 MB even for very common terms with 500 files. grpc-js
 * refuses a larger answer from its length prefix, before buffering it.
 */
export const DEFAULT_MAX_REPLY_BYTES = 128 * 1024 * 1024;
const SEARCH = '/zoekt.webserver.v1.WebserverService/Search';
const LIST = '/zoekt.webserver.v1.WebserverService/List';

const CHANNEL_OPTIONS = {
  'grpc.max_send_message_length': -1,
  'grpc.initial_reconnect_backoff_ms': 100,
  'grpc.max_reconnect_backoff_ms': 1000,
  // Never resend a search on our behalf.
  'grpc.enable_retries': 0,
};

export interface CallOptions {
  /** Epoch ms after which the call is abandoned (gRPC deadline). */
  deadline: number;
  /** The call's whole time budget, for the timeout error's message. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export class ZoektClient {
  readonly addr: string;
  readonly maxReplyBytes: number;
  private client: Client | null = null;

  constructor(addr?: string, maxReplyBytes = DEFAULT_MAX_REPLY_BYTES) {
    this.addr = addr || process.env.CODE_SEARCH_ZOEKT_ADDR || DEFAULT_ZOEKT_ADDR;
    if (!Number.isSafeInteger(maxReplyBytes) || maxReplyBytes < 1) throw new RangeError('maxReplyBytes must be an integer >= 1');
    this.maxReplyBytes = maxReplyBytes;
  }

  private channel(): Client {
    this.client ??= new Client(this.addr, credentials.createInsecure(), { ...CHANNEL_OPTIONS, 'grpc.max_receive_message_length': this.maxReplyBytes });
    return this.client;
  }

  /** Raw SearchResponse bytes for a serialized SearchRequest. */
  search(request: Buffer, opts: CallOptions): Promise<Buffer> {
    return this.unary(SEARCH, request, opts);
  }

  /** Raw ListResponse bytes for a serialized ListRequest. */
  list(request: Buffer, opts: CallOptions): Promise<Buffer> {
    return this.unary(LIST, request, opts);
  }

  close(): void {
    this.client?.close();
    this.client = null;
  }

  private unary(method: string, request: Buffer, opts: CallOptions): Promise<Buffer> {
    const { signal } = opts;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const client = this.channel();
    return new Promise<Buffer>((resolve, reject) => {
      const call = client.makeUnaryRequest<Buffer, Buffer>(
        method,
        (b: Buffer) => b,
        (b: Buffer) => b,
        request,
        new Metadata(),
        { deadline: new Date(opts.deadline) },
        (err: ServiceError | null, value?: Buffer) => {
          signal?.removeEventListener('abort', onAbort);
          if (!err) { resolve(value ?? Buffer.alloc(0)); return; }
          reject(this.toGrepError(err, client, opts, method));
        },
      );
      const onAbort = () => call.cancel();
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private toGrepError(err: ServiceError, client: Client, opts: CallOptions, method: string): GrepError {
    switch (err.code) {
      case status.CANCELLED:
        if (opts.signal?.aborted) return abortError(opts.signal);
        return new GrepError('zoekt_error', `Zoekt call cancelled: ${err.details}`);
      case status.DEADLINE_EXCEEDED:
        return new GrepTimeoutError(opts.timeoutMs, null);
      case status.UNAVAILABLE:
        // Start the next call on a fresh channel: no backoff left from this failure.
        if (this.client === client) { client.close(); this.client = null; }
        return new GrepError('zoekt_unavailable', `Zoekt web server at ${this.addr} is not reachable: ${err.details}`);
      case status.INVALID_ARGUMENT:
        // Zoekt's QFromProto: the only atom a caller controls that can fail is the regex.
        if (/^error parsing regexp: /.test(err.details)) return new GrepError('invalid_regex', err.details);
        return new GrepError('zoekt_error', `Zoekt rejected the query: ${err.details}`);
      case status.RESOURCE_EXHAUSTED: {
        // grpc-js refused the answer from its length prefix (stream-decoder.ts), before reading it.
        const size = /^Received message larger than max \((\d+) vs \d+\)/.exec(err.details);
        const mb = (b: number) => `${(b / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;
        // The repo list is not the matches: a limit below it is a setting to raise.
        if (size && method === LIST) return new GrepError('zoekt_error', `Zoekt's repo list is ${mb(Number(size[1]))}, over the ${mb(this.maxReplyBytes)} reply limit (CODE_SEARCH_GREP_MAX_REPLY_BYTES): raise the limit.`);
        if (size) return new GrepError('reply_too_large', `Matches too large to return: Zoekt's answer is ${mb(Number(size[1]))}, over the ${mb(this.maxReplyBytes)} reply limit. Narrow the search with repos, paths or languages, or a more specific pattern.`);
      }
      // falls through: Zoekt's own RESOURCE_EXHAUSTED
      default:
        return new GrepError('zoekt_error', `Zoekt error ${status[err.code] ?? err.code}: ${err.details}`);
    }
  }
}
