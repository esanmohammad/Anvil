/**
 * Side index on: a retriever bound to a snapshot
 * takes its permalink commits from that snapshot's manifest, never from
 * index_meta.json, so a permalink names the commit its row was built from.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { indexedCommits } from '../tools/indexed-commit.js';
import type { ServerContext } from '../server.js';

describe('indexedCommits with a snapshot-bound retriever', () => {
  it('reads the snapshot\'s commits: hex ids lower-cased, anything else null', async () => {
    const a = 'ABCDEF0123456789abcdef0123456789abcdef01';
    const retriever = { snapshot: { generation: 4, commits: { a, b: 'not-a-sha', c: 'f'.repeat(64) } } };
    // No project on disk: a read of index_meta.json would find nothing.
    const ctx = { projectName: `no-such-project-${process.pid}` } as unknown as ServerContext;
    const got = await indexedCommits(ctx, retriever, ['a', 'b', 'c', 'd', 'a']);
    assert.deepEqual([...got], [['a', a.toLowerCase()], ['b', null], ['c', 'f'.repeat(64)], ['d', null]]);
  });
});
