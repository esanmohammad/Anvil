/**
 * Row digests and multiset fingerprints for the side index's checks:
 * digest(row) = sha256 over the canonical JSON of
 * every column a reader returns (CHUNK_COLUMNS, `id` included), so two rows
 * with one digest are indistinguishable to every search.
 */

import { createHash } from 'node:crypto';
import type { CodeChunk } from '../types.js';
import { CHUNK_COLUMNS, chunkToRow } from '../vector-store.js';

/** A string as LanceDB stores it (UTF-8): a lone surrogate becomes U+FFFD. */
function canonical(v: unknown): unknown {
  if (v == null) return null;
  if (typeof v === 'string') return Buffer.from(v, 'utf8').toString('utf8');
  if (typeof v === 'bigint') return Number(v);
  return v;
}

/** Digest of a stored row (any object carrying the CHUNK_COLUMNS). */
export function rowDigest(row: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(CHUNK_COLUMNS.map((c) => canonical(row[c])))).digest('hex');
}

/** A stored string as a reader gets it: apache-arrow decodes each value with
 *  a default TextDecoder, which drops one leading BOM (U+FEFF). */
const readBack = (v: unknown): unknown => (typeof v === 'string' && v.charCodeAt(0) === 0xfeff ? v.slice(1) : v);

/** The row a chunk is stored as, as it reads back (CHUNK_COLUMNS only). */
function chunkReadBack(chunk: CodeChunk): Record<string, unknown> {
  const row = chunkToRow({ ...chunk, embedding: [] }) as unknown as Record<string, unknown>;
  return Object.fromEntries(CHUNK_COLUMNS.map((c) => [c, readBack(row[c])]));
}

/** Digest of the row a chunk is stored as, as it reads back. */
export function chunkDigest(chunk: CodeChunk): string {
  return rowDigest(chunkReadBack(chunk));
}

/** The first CHUNK_COLUMNS column where a stored row differs from the row
 *  `chunk` should read back as; null when none does. */
export function differingColumn(stored: Record<string, unknown>, chunk: CodeChunk): string | null {
  const want = chunkReadBack(chunk);
  return CHUNK_COLUMNS.find((c) => JSON.stringify(canonical(stored[c])) !== JSON.stringify(canonical(want[c]))) ?? null;
}

/** Order-free fingerprint of a multiset of strings: count and two 64-bit
 *  sums of each member's hash. Equal multisets give equal fingerprints; a
 *  difference goes unnoticed with probability ~2^-128. */
export class MultisetFingerprint {
  count = 0;
  private a = 0n;
  private b = 0n;

  add(member: string): void {
    const h = createHash('sha256').update(member).digest();
    this.a = BigInt.asUintN(64, this.a + h.readBigUInt64BE(0));
    this.b = BigInt.asUintN(64, this.b + h.readBigUInt64BE(8));
    this.count++;
  }

  equals(o: MultisetFingerprint | undefined): boolean {
    if (!o) return this.count === 0;
    return this.count === o.count && this.a === o.a && this.b === o.b;
  }
}

/** Fingerprint member for a row identity: (id, contentHash). */
export const idHashKey = (id: string, contentHash: string): string => `${id}\u0000${contentHash}`;

/** repo → fingerprint, adding `member` under `repo`. */
export function addTo(map: Map<string, MultisetFingerprint>, repo: string, member: string): void {
  let f = map.get(repo);
  if (!f) map.set(repo, (f = new MultisetFingerprint()));
  f.add(member);
}
