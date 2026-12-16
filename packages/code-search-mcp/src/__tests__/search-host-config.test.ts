/**
 * What the primary gives the search host it forks, and only the host:
 * MALLOC_ARENA_MAX=8 unless the environment sets it, and
 * CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES as its LanceDB cache budget in
 * place of the shared CODE_SEARCH_STORAGE_CACHE_MAX_BYTES. The env and config
 * the rest of the server uses (workers, index child) stay as they were.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';
import { searchHostConfig, searchHostEnv, searchHostLimits } from '../server.js';

describe('searchHostLimits', () => {
  it('defaults to 32 searches at once, 8 of them vector queries (the values before the setting existed)', () => {
    assert.deepEqual(searchHostLimits({}), { maxQueries: 32, maxVectorQueries: 8 });
  });

  it('takes CODE_SEARCH_SEARCH_HOST_MAX_QUERIES and CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES', () => {
    assert.deepEqual(searchHostLimits({ CODE_SEARCH_SEARCH_HOST_MAX_QUERIES: '48', CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES: '16' }), { maxQueries: 48, maxVectorQueries: 16 });
    assert.deepEqual(searchHostLimits({ CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES: '12' }), { maxQueries: 32, maxVectorQueries: 12 });
  });

  it('uses the default for a value that is not a positive integer', () => {
    for (const bad of ['', '0', '-4', '1.5', 'sixteen', '1e400']) {
      assert.deepEqual(searchHostLimits({ CODE_SEARCH_SEARCH_HOST_MAX_QUERIES: bad, CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES: bad }), { maxQueries: 32, maxVectorQueries: 8 }, bad);
    }
  });

  it('lowers a vector limit above the total to the total', () => {
    assert.deepEqual(searchHostLimits({ CODE_SEARCH_SEARCH_HOST_MAX_QUERIES: '6' }), { maxQueries: 6, maxVectorQueries: 6 });
    assert.deepEqual(searchHostLimits({ CODE_SEARCH_SEARCH_HOST_MAX_QUERIES: '10', CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES: '24' }), { maxQueries: 10, maxVectorQueries: 10 });
  });
});

describe('searchHostEnv', () => {
  it('adds MALLOC_ARENA_MAX=8 to a copy of the environment', () => {
    const env = { PATH: '/bin', CODE_SEARCH_WORKERS: '4' };
    assert.deepEqual(searchHostEnv(env), { PATH: '/bin', CODE_SEARCH_WORKERS: '4', MALLOC_ARENA_MAX: '8' });
    assert.deepEqual(env, { PATH: '/bin', CODE_SEARCH_WORKERS: '4' }, 'the primary\'s env (the workers\' and index child\'s) is untouched');
  });

  it('keeps a MALLOC_ARENA_MAX the environment sets', () => {
    assert.equal(searchHostEnv({ MALLOC_ARENA_MAX: '2' }).MALLOC_ARENA_MAX, '2');
    assert.equal(searchHostEnv({ MALLOC_ARENA_MAX: '96' }).MALLOC_ARENA_MAX, '96');
  });
});

describe('searchHostConfig', () => {
  const shared = (): KnowledgeConfig => ({
    embedding: { provider: 'custom' },
    storage: {
      blob: { basePath: '/data/p' },
      vector: { lancedb: { index: { nprobes: 150 } } },
      cache: { dir: '/tmp/cache', maxBytes: 2147483648, mode: 'ram' },
    },
  } as unknown as KnowledgeConfig);

  it('gives the host CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES as its cache budget', () => {
    const config = shared();
    const host = searchHostConfig(config, { CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES: '4294967296' });
    assert.deepEqual(host.storage?.cache, { dir: '/tmp/cache', maxBytes: 4294967296, mode: 'ram' });
    assert.deepEqual(host.storage?.blob, config.storage?.blob);
    assert.deepEqual(host.storage?.vector, config.storage?.vector);
    assert.deepEqual(host.embedding, config.embedding);
    assert.deepEqual(config, shared(), 'the shared config (the index child\'s, the workers\') is untouched');
  });

  it('sets a budget when no shared one is set', () => {
    const host = searchHostConfig({} as KnowledgeConfig, { CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES: '67108864' });
    assert.equal(host.storage?.cache?.maxBytes, 67108864);
    assert.equal(host.storage?.cache?.mode, 'ram');
  });

  it('unset or not a positive number: the shared budget, as today', () => {
    for (const raw of [undefined, '', '0', '-5', 'abc']) {
      const config = shared();
      assert.equal(searchHostConfig(config, { CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES: raw }), config, String(raw));
    }
  });
});
