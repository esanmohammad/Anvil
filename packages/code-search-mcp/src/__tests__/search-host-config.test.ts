/**
 * What the primary gives the search host it forks, and only the host:
 * MALLOC_ARENA_MAX=4 unless the environment sets it. The env the rest of the
 * server uses (workers, index child) stays as it was.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { searchHostEnv } from '../server.js';

describe('searchHostEnv', () => {
  it('adds MALLOC_ARENA_MAX=4 to a copy of the environment', () => {
    const env = { PATH: '/bin', CODE_SEARCH_WORKERS: '4' };
    assert.deepEqual(searchHostEnv(env), { PATH: '/bin', CODE_SEARCH_WORKERS: '4', MALLOC_ARENA_MAX: '4' });
    assert.deepEqual(env, { PATH: '/bin', CODE_SEARCH_WORKERS: '4' }, 'the primary\'s env (the workers\' and index child\'s) is untouched');
  });

  it('keeps a MALLOC_ARENA_MAX the environment sets', () => {
    assert.equal(searchHostEnv({ MALLOC_ARENA_MAX: '8' }).MALLOC_ARENA_MAX, '8');
    assert.equal(searchHostEnv({ MALLOC_ARENA_MAX: '96' }).MALLOC_ARENA_MAX, '96');
  });
});
