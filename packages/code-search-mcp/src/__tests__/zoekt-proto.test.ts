/**
 * The hand-written Zoekt codec: every field number it uses equals the vendored
 * protos', requests encode as protobuf expects (negative int64, oneof false,
 * map entries), and responses decode with counts, lines and text offsets.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FIELDS, Reader, decodeListResponse, decodeSearchResponse, encodeListRequest, encodeSearchRequest,
} from '../zoekt/proto.js';
import { searchOptions } from '../zoekt/query.js';
import { pb } from './_zoekt.js';

const PROTO_DIR = fileURLToPath(new URL('../../src/zoekt/protos/zoekt/webserver/v1/', import.meta.url));

/** message name -> field name -> number, from the .proto text (nested messages by their own name). */
function protoFields(): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const f of ['query.proto', 'webserver.proto']) {
    const text = readFileSync(PROTO_DIR + f, 'utf8').replace(/\/\/[^\n]*/g, '');
    // Scopes: a message name, or "" for any other block (oneof, enum, service, rpc).
    const stack: string[] = [];
    const re = /message\s+(\w+)\s*\{|\{|\}|(?:repeated\s+|optional\s+)?(map<[^>]+>|[\w.]+)\s+(\w+)\s*=\s*(\d+)\s*;/g;
    for (const tok of text.matchAll(re)) {
      if (tok[1]) stack.push(tok[1]);
      else if (tok[0] === '{') stack.push('');
      else if (tok[0] === '}') stack.pop();
      else {
        // A oneof member belongs to the enclosing message.
        const msg = [...stack].reverse().find((s) => s !== '');
        if (!msg) continue;
        if (!out.has(msg)) out.set(msg, new Map());
        out.get(msg)!.set(tok[3], Number(tok[4]));
      }
    }
  }
  return out;
}

describe('zoekt proto codec', () => {
  it('uses the field numbers of the vendored protos', () => {
    const proto = protoFields();
    let checked = 0;
    for (const [msg, fields] of Object.entries(FIELDS)) {
      const want = msg === 'Duration' ? new Map([['seconds', 1], ['nanos', 2]]) : proto.get(msg); // google.protobuf.Duration
      assert.ok(want, `message ${msg} is in the protos`);
      for (const [name, num] of Object.entries(fields)) {
        assert.equal(num, want!.get(name), `${msg}.${name}`);
        checked++;
      }
    }
    assert.ok(checked >= 60, `checked ${checked} fields`);
  });

  it('writes the match caps (maxMatches + 1 per shard, maxMatches in total), -1 as a 10-byte varint, and omits zero limits', () => {
    const buf = encodeSearchRequest({ const: true }, { ...searchOptions(0, 1500, 100_000), totalMaxMatchCount: -1 });
    // SearchRequest.opts is field 2: find it and walk its fields.
    const r = new Reader(buf);
    const seen = new Map<number, number[]>();
    while (!r.done()) {
      const t = r.tag();
      if (t.field !== 2) { r.skip(t.wire); continue; }
      const [s, e] = r.span();
      const o = new Reader(buf, s, e);
      while (!o.done()) {
        const u = o.tag();
        if (u.wire === 0) {
          const start = o.pos;
          o.varint();
          seen.set(u.field, [...buf.subarray(start, o.pos)]);
        } else o.skip(u.wire);
      }
    }
    const minus1 = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
    assert.deepEqual(seen.get(FIELDS.SearchOptions.shard_max_match_count), [0xa1, 0x8d, 0x06], '100,001');
    assert.deepEqual(seen.get(FIELDS.SearchOptions.total_max_match_count), minus1);
    assert.deepEqual(searchOptions(0, 1500, 100_000).totalMaxMatchCount, 100_000);
    assert.deepEqual(seen.get(FIELDS.SearchOptions.chunk_matches), [1]);
    for (const f of [FIELDS.SearchOptions.shard_repo_max_match_count, FIELDS.SearchOptions.max_doc_display_count, FIELDS.SearchOptions.max_match_display_count, FIELDS.SearchOptions.num_context_lines]) {
      assert.equal(seen.has(f), false, `field ${f} is 0 and left out`);
    }
  });

  it('encodes Q.const false explicitly (a oneof member)', () => {
    const t = encodeSearchRequest({ const: false }, searchOptions(0, 0, 100_000));
    // query (1) -> Q { const (5) = 0 }: bytes 0a 02 28 00
    assert.deepEqual([...t.subarray(0, 4)], [0x0a, 0x02, 0x28, 0x00]);
    const l = encodeListRequest();
    assert.deepEqual([...l.subarray(0, 4)], [0x0a, 0x02, 0x28, 0x01]);
  });

  const fv = pb.v, fb = pb.b, loc = pb.location, range = pb.range;

  it('decodes stats, files, ranges, lines and chunk text offsets', () => {
    const chunk1 = [...fb(1, 'foo bar\nbaz foo\n'), ...fb(2, loc(3)), ...fb(4, range(3, 3)), ...fb(4, range(4, 4)), ...fv(8, 3)];
    const chunk2 = [...fb(1, 'x\n'), ...fb(2, loc(9)), ...fb(4, range(9, 10))];
    const nameChunk = [...fb(1, 'a.go'), ...fb(2, loc(1)), ...fv(3, 1), ...fb(4, range(1, 1))];
    const file = [
      0x09, 0, 0, 0, 0, 0, 0, 0xf0, 0x3f, // score (double, wire 1)
      ...fb(3, 'dir/a.go'), ...fb(4, 'github.com/o/r'), ...fb(7, chunk1), ...fb(7, chunk2), ...fb(7, nameChunk), ...fb(12, 'Go'), ...fb(15, 'abc123'),
    ];
    const stats = [...fv(3, 0), ...fv(5, 1), ...fv(11, 2), ...fv(13, 3), ...fb(4, [...fv(1, 2), ...fv(2, 500_000_000)])];
    const buf = Buffer.from([...fb(1, stats), ...fb(3, file)]);
    const d = decodeSearchResponse(buf);
    assert.deepEqual(d.stats, { crashes: 0, durationMs: 2500, fileCount: 1, filesConsidered: 0, filesSkipped: 0, shardsScanned: 0, shardsSkipped: 2, matchCount: 3, flushReason: 0 });
    assert.equal(d.files.length, 1);
    const f = d.files[0];
    assert.equal(f.repository, 'github.com/o/r');
    assert.equal(f.path, 'dir/a.go');
    assert.equal(f.language, 'Go');
    assert.equal(f.version, 'abc123');
    assert.equal(f.matchCount, 3, 'file-name chunk ranges are not content matches');
    assert.deepEqual(f.matchLines, [3, 4, 9, 10]);
    assert.equal(f.chunks.length, 6);
    assert.equal(buf.toString('utf8', f.chunks[0], f.chunks[1]), 'foo bar\nbaz foo\n');
    assert.equal(f.chunks[2], 3);
    assert.equal(buf.toString('utf8', f.chunks[3], f.chunks[4]), 'x\n');
  });

  it('decodes List: name, source, first branch commit and index shards', () => {
    const repo = [...fv(1, 7), ...fb(2, 'github.com/acme/x'), ...fb(4, '/data/sources/x'), ...fb(5, [...fb(1, 'HEAD'), ...fb(2, 'c0ffee')]), ...fb(5, [...fb(1, 'dev'), ...fb(2, 'beef')])];
    const buf = Buffer.from([...fb(1, [...fb(3, [...fv(1, 1), ...fv(2, 3), ...fv(3, 40)]), ...fb(1, repo)]), ...fv(3, 1)]);
    assert.deepEqual(decodeListResponse(buf), { repos: [{ name: 'github.com/acme/x', source: '/data/sources/x', commit: 'c0ffee', shards: 3 }], crashes: 1 });
  });

  it('refuses truncated input instead of reading past it', () => {
    assert.throws(() => decodeSearchResponse(Buffer.from([0x1a, 0x10, 0x01])), /truncated/);
  });
});
