/**
 * Upgrading to the release that indexes Ruby (and C# / Kotlin) files: a repo
 * indexed by the previous release (source set v2) is walked once, and only
 * the files of the newly indexable languages are chunked and embedded. Every
 * other file (a .go file here) keeps its chunks and vectors, and an untouched
 * repo with none of the new languages embeds nothing.
 *
 * The "old index" hides the .rb file with ignorePatterns, then stamps
 * sourceSetVersion 2: the state the previous release left behind.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildKBFromPath, embedFromPath, invalidateRetriever } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk } from '@esankhan3/anvil-knowledge-core';
import { iterateRepoChunks } from '../repo-chunks.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' };

async function withEnv(vars: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { await body(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const GO_FILE = 'cmd/main.go';
const RB_FILE = 'app/ledger.rb';
const GO = 'package main\n\nfunc ProcessLedger(n int) int {\n\tx := n * 2\n\treturn x + len("ledger")\n}\n';
const RB = 'module Shop\n  class Ledger\n    def reconcile_entries(batch)\n      batch.size\n    end\n  end\nend\n';
const PREVIOUS_SOURCE_SET = 2;

async function repoChunks(f: KbFixture, repo: string): Promise<CodeChunk[]> {
  const out: CodeChunk[] = [];
  for await (const c of iterateRepoChunks(f.storage().blobs, [repo])) out.push(c);
  return out;
}

type Meta = { sourceSetVersion?: number; files?: Record<string, unknown> } & Record<string, unknown>;
const readMeta = async (f: KbFixture, repo: string): Promise<Meta> =>
  (await f.storage().blobs.getJson<Meta>(`${repo}/index_meta.json`))!;

async function run(f: KbFixture): Promise<{ logs: string[]; stale: Array<{ repoName: string; filePath: string }> }> {
  const logs: string[] = [];
  await buildKBFromPath(f.project, f.ws, { config: f.config, onProgress: (m: string) => logs.push(m) });
  const stale = JSON.parse(await f.storage().blobs.getText('deleted_files.json') ?? '[]') as Array<{ repoName: string; filePath: string }>;
  await embedFromPath(f.project, { config: f.config });
  await invalidateRetriever(f.project);
  return { logs, stale };
}

async function scenario(f: KbFixture): Promise<void> {
  f.repo('svc', { [GO_FILE]: GO, [RB_FILE]: RB });
  f.repo('web', { 'src/b.ts': fn('gammaWeb') });

  // The previous release: .rb not indexable.
  f.config.chunking.ignorePatterns = ['ledger.rb'];
  await run(f);
  for (const repo of ['svc', 'web']) {
    const meta = await readMeta(f, repo);
    meta.sourceSetVersion = PREVIOUS_SOURCE_SET;
    await f.storage().blobs.putJson(`${repo}/index_meta.json`, meta);
    assert.ok(!(RB_FILE in (meta.files ?? {})), `${repo}: old fileIndex lacks the .rb`);
  }
  assert.equal((await f.search('reconcile_entries')).length, 0, 'not searchable before');
  const goBefore = (await repoChunks(f, 'svc')).filter((c) => c.filePath === GO_FILE);
  const svcBefore = await repoChunks(f, 'svc');
  const webBefore = await repoChunks(f, 'web');
  assert.ok(goBefore.length > 0);
  delete f.config.chunking.ignorePatterns;

  // Upgrade run: nothing was committed since.
  const embeddedBefore = f.embedded();
  const up = await run(f);
  assert.ok(!up.logs.some((m) => m.includes('Skipping svc')), 'svc (unchanged sha) is not skipped');
  assert.ok(up.logs.some((m) => m.includes('Re-indexing svc — indexable file types changed (source set v2 → v')), 're-index reason logged');
  assert.deepEqual(up.stale.filter((s) => s.repoName === 'svc').map((s) => s.filePath), [RB_FILE], 'svc: only the .rb is re-chunked');
  assert.deepEqual(up.stale.filter((s) => s.repoName === 'web'), [], 'web: no file re-chunked');

  const svcAfter = await repoChunks(f, 'svc');
  const rbChunks = svcAfter.filter((c) => c.filePath === RB_FILE);
  assert.ok(rbChunks.length > 0, '.rb chunked');
  assert.ok(rbChunks.some((c) => c.entityName === 'reconcile_entries' && c.entityType === 'method'), '.rb chunk carries the method entity');
  assert.deepEqual(
    svcAfter.map((c) => c.id).sort(),
    [...svcBefore.map((c) => c.id), ...rbChunks.map((c) => c.id)].sort(),
    'svc: old chunks (the .go file included) unchanged, plus the .rb chunks',
  );
  assert.deepEqual(
    svcAfter.filter((c) => c.filePath === GO_FILE).map((c) => c.id).sort(),
    goBefore.map((c) => c.id).sort(),
    '.go chunks reused',
  );
  assert.deepEqual((await repoChunks(f, 'web')).map((c) => c.id).sort(), webBefore.map((c) => c.id).sort(), 'web chunks unchanged');
  assert.equal(f.embedded() - embeddedBefore, rbChunks.length, 'only the .rb chunks are embedded');
  assert.equal((await f.search('reconcile_entries'))[0]?.filePath, RB_FILE, 'the .rb file is searchable by its method');

  // Exactly once: the next run skips both repos.
  const embeddedAfter = f.embedded();
  const next = await run(f);
  assert.ok(next.logs.some((m) => m.includes('Skipping svc — unchanged')), 'svc skipped next run');
  assert.ok(next.logs.some((m) => m.includes('Skipping web — unchanged')), 'web skipped next run');
  assert.equal(f.embedded(), embeddedAfter, 'nothing embedded on the next run');
}

describe('source set — the new languages are re-chunked once, nothing else', () => {
  it('flag off', async (t) => {
    await withKbFixture(t, (f) => scenario(f));
  });
  it('side index on', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, (f) => scenario(f)));
  });
});
