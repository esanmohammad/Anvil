/**
 * Real calibration queries: with calibration_queries.json in the index's blob
 * store, the writer calibrates nprobes on those queries (trimmed,
 * deduplicated, embedded like any query) instead of texts sampled from
 * chunks, and records where the count came from. An edit to the file
 * recalibrates on the next run, even with nothing else changed; an unchanged
 * file does not. Real buildKB + embed + LanceDB, with a small IVF_PQ index so
 * the writer trains and calibrates; skips when the native binding can't load.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CALIBRATION_QUERIES_KEY, readVectorIndexHealth } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

describe('calibration_queries.json', () => {
  it('calibrates on the real queries when present, else on sampled probes; an edit recalibrates', async (t) => {
    await withKbFixture(t, async (f) => {
      f.config.storage = { vector: { lancedb: { index: { type: 'ivf_pq', minRows: 256, numPartitions: 4, numSubVectors: 2 } } } };
      f.repo('svc', Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/m${i}.ts`, fn(`handler${i}`)])));
      const health = () => readVectorIndexHealth(f.storage().blobs);

      await f.index();
      const sampled = await health();
      assert.equal(sampled?.calibrationKey, 'knee-v1:sampled');
      assert.ok(sampled?.nprobes && sampled.calibrationCurve?.length);

      await f.storage().blobs.putJson(CALIBRATION_QUERIES_KEY, ['send transactional email', '  retry failed webhook ', 'send transactional email', 7, '']);
      let embedded = f.embedded();
      await f.index(); // no repo changed
      const real = await health();
      assert.match(real?.calibrationKey ?? '', /^knee-v1:real-[0-9a-f]{12}$/);
      assert.equal(real?.calibrationQueries, 2, 'trimmed, deduplicated, strings only');
      assert.equal(f.embedded() - embedded, 2, 'the two queries embedded, nothing else');

      embedded = f.embedded();
      await f.index();
      assert.equal(f.embedded(), embedded, 'unchanged file, no growth: no recalibration');
      assert.equal((await health())?.calibrationKey, real?.calibrationKey);

      await f.storage().blobs.putJson(CALIBRATION_QUERIES_KEY, ['send transactional email', 'retry failed webhook', 'unsubscribe handler']);
      await f.index();
      const edited = await health();
      assert.notEqual(edited?.calibrationKey, real?.calibrationKey);
      assert.equal(edited?.calibrationQueries, 3, 'an edit recalibrates');
    });
  });
});
