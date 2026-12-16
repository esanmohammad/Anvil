/**
 * Search-host wire protocol (search-host plan §4.2). One frame per request or
 * reply on a Unix socket:
 *
 *   u32 frameLen | u32 headerLen | header JSON | body        (big-endian)
 *
 * `frameLen` counts the bytes after itself (4 + headerLen + body). A request's
 * header is `{id, op, project?, spec?, snapshot?}` and its body the query
 * vector as raw Float32 bytes (`encodeQuerySpec`); a reply's header is `{id,
 * ok, error?, retryable?, result?}` and its body Arrow IPC stream bytes for `run`.
 *
 * Side index on: `snapshot` names the generation a
 * request must read; a host that no longer holds it answers `{ok: false,
 * retryable: true, error: 'snapshot-gone'}`. Op `snapshot` returns the
 * host's current {@link SnapshotInfo} (null while it serves no manifest).
 */

import type { WireQuerySpec } from '../table-executor.js';
import type { VectorIndexHealth } from '../types.js';

/** Largest frame either side sends or accepts. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** How long a client waits for a reply. */
export const REQUEST_TIMEOUT_MS = 30_000;

export type SearchHostOp = 'run' | 'listIndices' | 'countRows' | 'stats' | 'snapshot';

export interface RequestHeader {
  id: number;
  op: SearchHostOp;
  project?: string;
  spec?: WireQuerySpec;
  /** Side index: the generation this request reads (run, listIndices, countRows). */
  snapshot?: number;
}

/** The error of a request naming a generation the host no longer holds. */
export const SNAPSHOT_GONE = 'snapshot-gone';

/** What a reader bound to one side-index generation needs from its manifest. */
export interface SnapshotInfo {
  generation: number;
  /** repo → the commit its rows were built from. */
  commits: Record<string, string>;
  vectorIndex: VectorIndexHealth | null;
}

export interface ReplyHeader {
  id: number;
  ok: boolean;
  error?: string;
  /** The same request may succeed if sent again; the client retries it once. */
  retryable?: boolean;
  /** listIndices / countRows / stats: the answer. */
  result?: unknown;
  /** run: the host has no table for the project yet (no rows, as a store with no table returns). */
  noTable?: boolean;
}

export interface Frame {
  header: any;
  body: Buffer;
}

/** A frame that breaks the protocol: the connection can't be read further. */
export class FrameError extends Error {}

const EMPTY = Buffer.alloc(0);

/** One frame as bytes. Throws FrameError past `maxFrame`. */
export function encodeFrame(header: object, body: Uint8Array = EMPTY, maxFrame = MAX_FRAME_BYTES): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  const frameLen = 4 + json.length + body.byteLength;
  if (frameLen > maxFrame) throw new FrameError(`frame of ${frameLen} bytes exceeds the ${maxFrame}-byte limit`);
  const head = Buffer.allocUnsafe(8);
  head.writeUInt32BE(frameLen, 0);
  head.writeUInt32BE(json.length, 4);
  return Buffer.concat([head, json, body]);
}

/** Splits a byte stream into frames, whatever the chunking: a frame split
 *  across reads, or several frames in one read. */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private size = 0;
  /** The current frame's frameLen, once its first 4 bytes arrived. */
  private frameLen = -1;

  constructor(private readonly maxFrame = MAX_FRAME_BYTES) {}

  /** The frames `chunk` completes. Throws FrameError on a frame over the
   *  limit or a header that doesn't fit its frame. */
  push(chunk: Buffer): Frame[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.size += chunk.length;
    }
    const frames: Frame[] = [];
    for (;;) {
      if (this.frameLen < 0) {
        if (this.size < 4) break;
        const frameLen = this.take(4).readUInt32BE(0);
        if (frameLen > this.maxFrame) throw new FrameError(`frame of ${frameLen} bytes exceeds the ${this.maxFrame}-byte limit`);
        if (frameLen < 4) throw new FrameError(`frame length ${frameLen} is shorter than its header length field`);
        this.frameLen = frameLen;
      }
      if (this.size < this.frameLen) break;
      const frame = this.take(this.frameLen);
      this.frameLen = -1;
      const headerLen = frame.readUInt32BE(0);
      if (headerLen > frame.length - 4) throw new FrameError(`header length ${headerLen} exceeds its ${frame.length}-byte frame`);
      let header: unknown;
      try {
        header = JSON.parse(frame.toString('utf8', 4, 4 + headerLen));
      } catch {
        throw new FrameError('frame header is not JSON');
      }
      frames.push({ header, body: frame.subarray(4 + headerLen) });
    }
    return frames;
  }

  /** The next `n` buffered bytes (n ≤ size). */
  private take(n: number): Buffer {
    let head = this.chunks[0];
    if (head.length < n) {
      head = Buffer.concat(this.chunks, this.size);
      this.chunks = [head];
    }
    const out = head.subarray(0, n);
    if (head.length === n) this.chunks.shift();
    else this.chunks[0] = head.subarray(n);
    this.size -= n;
    return out;
  }
}
