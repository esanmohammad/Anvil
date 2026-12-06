/**
 * The config the primary gives the search host it forks, and only the host:
 * CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES as its LanceDB cache budget in place
 * of the shared CODE_SEARCH_STORAGE_CACHE_MAX_BYTES. The config the rest of
 * the server uses (workers, index child) stays as it was.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';
import { searchHostConfig } from '../server.js';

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
