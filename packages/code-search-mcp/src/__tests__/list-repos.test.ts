/**
 * list_repos pages and filters. At org scale the whole list (1,686 repos with
 * descriptions, ~124k tokens) is far over an agent's tool-result limit, so it
 * returns one page in name order, says how to get the next, and narrows by words
 * matched against name, role, domain and description.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStorage, type RepoProfile } from '@esankhan3/anvil-knowledge-core';

import { handleProfileTool, registerProfileTools } from '../tools/profile.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const PROJECT = 'repos';
let tmp = '';
let prevDataDir: string | undefined;

function ctx(projectName = PROJECT, directoryPath: string | null = null): ServerContext {
  return {
    projectName,
    directoryPath,
    indexReady: true,
    startedAt: 0,
    indexing: {
      status: 'idle', phase: null, message: null, percent: 0,
      startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, history: [],
    },
  };
}
const list = async (args: Record<string, unknown>, c = ctx()): Promise<{ text: string; isError: boolean }> => {
  const r: any = await handleProfileTool('list_repos', args, c);
  return { text: r?.content?.[0]?.text ?? '', isError: r?.isError === true };
};
const names = (text: string): string[] => [...text.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1]);

// 250 repos written out of name order; every 10th is billing.
const ALL = Array.from({ length: 250 }, (_, i) => `svc-${String(i).padStart(3, '0')}`);

before(async () => {
  prevDataDir = process.env.CODE_SEARCH_DATA_DIR;
  tmp = mkdtempSync(join(tmpdir(), 'cs-list-repos-'));
  process.env.CODE_SEARCH_DATA_DIR = tmp;
  resetServerConfig();
  const blobs = resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs;
  for (const name of [...ALL].reverse()) {
    const i = Number(name.slice(4));
    const profile: RepoProfile = {
      name, role: 'service', domain: i % 10 === 0 ? 'billing' : 'email-delivery',
      description: `Handles workload ${i}.`, technologies: [], exposes: [], consumes: [], entryPoints: [],
      profiledAt: '2026-12-06T00:00:00Z', profiledBy: 'test', fingerprintHash: name,
    };
    await blobs.putJson(`${name}/profile.json`, profile);
  }
});

after(() => {
  if (prevDataDir === undefined) delete process.env.CODE_SEARCH_DATA_DIR;
  else process.env.CODE_SEARCH_DATA_DIR = prevDataDir;
  resetServerConfig();
  rmSync(tmp, { recursive: true, force: true });
});

describe('list_repos', () => {
  it('returns the first 100 in name order and says how to get the next page', async () => {
    const { text } = await list({});
    assert.deepEqual(names(text), ALL.slice(0, 100));
    assert.match(text, /^# Indexed Repos: 1–100 of 250/);
    assert.match(text, /offset=100/);
  });

  it('pages with offset and limit; the last page has no next page', async () => {
    assert.deepEqual(names((await list({ offset: 5, limit: 10 })).text), ALL.slice(5, 15));
    const last = await list({ offset: 200 });
    assert.deepEqual(names(last.text), ALL.slice(200));
    assert.doesNotMatch(last.text, /offset=/);
  });

  it('keeps the old output when everything fits on one page', async () => {
    const { text } = await list({ limit: 500 });
    assert.match(text, /^# Indexed Repos \(250\)\n/);
    assert.equal(names(text).length, 250);
  });

  it('filters by every word, case-insensitively, over name, role, domain and description', async () => {
    const billing = await list({ query: 'BILLING' });
    assert.deepEqual(names(billing.text), ALL.filter((_, i) => i % 10 === 0));
    assert.match(billing.text, /^# Indexed Repos matching "BILLING": 25 of 250/);
    assert.deepEqual(names((await list({ query: 'billing workload 120.' })).text), ['svc-120']);
    assert.deepEqual(names((await list({ query: 'svc-00' })).text), ALL.slice(0, 10));
  });

  it('says so, without an error, when nothing matches or the offset is past the end', async () => {
    const none = await list({ query: 'kafka' });
    assert.equal(none.isError, false);
    assert.match(none.text, /No indexed repo matches "kafka" \(250 repos\)/);
    const past = await list({ offset: 300 });
    assert.equal(past.isError, false);
    assert.match(past.text, /No repos at offset 300: there are 250/);
  });

  it('advertises and validates query, limit and offset', async () => {
    const props = registerProfileTools().find((t) => t.name === 'list_repos')!.inputSchema.properties as Record<string, any>;
    assert.deepEqual(Object.keys(props).sort(), ['limit', 'offset', 'query']);
    assert.equal((await list({ limit: 0 })).isError, true);
    assert.equal((await list({ offset: -1 })).isError, true);
    assert.equal((await list({ query: 7 })).isError, true);
  });

  it('pages the not-yet-profiled fallback the same way', async () => {
    const ws = join(tmp, 'ws');
    for (const n of ['zeta', 'alpha', 'mid']) mkdirSync(join(ws, n, '.git'), { recursive: true });
    const { text } = await list({ limit: 2 }, ctx('unprofiled', ws));
    assert.deepEqual(names(text), ['alpha', 'mid']);
    assert.match(text, /not yet profiled/);
    assert.match(text, /offset=2/);
  });
});
