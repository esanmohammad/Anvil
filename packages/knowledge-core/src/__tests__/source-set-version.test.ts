/**
 * Files that become indexable when the source extension set grows.
 *
 * An update re-chunks only what changed: an unchanged repo is skipped, and a
 * repo with new commits is re-chunked from a git diff. So existing, unedited
 * files whose extension was just added (such as .mjs) were never indexed. A
 * repo indexed under an older source set (index_meta without sourceSetVersion)
 * gets one full walk; the content-hash cache keeps its unchanged files from
 * being re-chunked or re-embedded.
 *
 * The "old index" is built with the .mjs files ignored (ignorePatterns), then
 * its sourceSetVersion removed — the state a pre-.mjs index is in.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildKBFromPath, embedFromPath, invalidateRetriever } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk } from '@esankhan3/anvil-knowledge-core';
import { iterateRepoChunks } from '../repo-chunks.js';
import { SOURCE_SET_VERSION } from '../file-walker.js';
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

const SVC_MJS = 'backend/scripts/copy-assets.mjs';
const WEB_MJS = 'scripts/build-step.mjs';
const mjs = (name: string): string =>
  `import { cpSync } from 'node:fs';\n\nexport function ${name}(src, dst) {\n  cpSync(src, dst, { recursive: true });\n  return [src, dst];\n}\n`;

async function repoChunks(f: KbFixture, repo: string): Promise<CodeChunk[]> {
  const out: CodeChunk[] = [];
  for await (const c of iterateRepoChunks(f.storage().blobs, [repo])) out.push(c);
  return out;
}

type Meta = { sourceSetVersion?: number; files?: Record<string, unknown> } & Record<string, unknown>;
const readMeta = async (f: KbFixture, repo: string): Promise<Meta> =>
  (await f.storage().blobs.getJson<Meta>(`${repo}/index_meta.json`))!;

/** buildKB + embed, returning buildKB's progress lines and the stale-file list it wrote. */
async function run(f: KbFixture): Promise<{ logs: string[]; stale: Array<{ repoName: string; filePath: string }> }> {
  const logs: string[] = [];
  await buildKBFromPath(f.project, f.ws, { config: f.config, onProgress: (m: string) => logs.push(m) });
  const stale = JSON.parse(await f.storage().blobs.getText('deleted_files.json') ?? '[]') as Array<{ repoName: string; filePath: string }>;
  await embedFromPath(f.project, { config: f.config });
  await invalidateRetriever(f.project);
  return { logs, stale };
}

async function scenario(f: KbFixture, side: boolean): Promise<void> {
  // svc: unchanged across the upgrade (case a). web: gets a commit to another file (case c).
  f.repo('svc', { 'src/a.ts': fn('alphaSvc') + fn('betaSvc'), [SVC_MJS]: mjs('copyAssetsToDist') });
  f.repo('web', { 'src/b.ts': fn('gammaWeb'), 'src/c.ts': fn('deltaOld'), [WEB_MJS]: mjs('buildStepRunner') });

  // The old index: .mjs not indexable, no sourceSetVersion recorded.
  f.config.chunking.ignorePatterns = ['copy-assets.mjs', 'build-step.mjs'];
  await run(f);
  for (const repo of ['svc', 'web']) {
    const meta = await readMeta(f, repo);
    delete meta.sourceSetVersion;
    await f.storage().blobs.putJson(`${repo}/index_meta.json`, meta);
    assert.ok(!(SVC_MJS in (meta.files ?? {})) && !(WEB_MJS in (meta.files ?? {})), `${repo}: old fileIndex lacks the .mjs`);
  }
  assert.equal((await f.search('copyAssetsToDist')).filter((c) => c.filePath === SVC_MJS).length, 0, 'not searchable before');
  const svcBefore = await repoChunks(f, 'svc');
  const webBefore = await repoChunks(f, 'web');

  f.write('web', 'src/c.ts', fn('deltaNew'));
  f.commit('web');
  delete f.config.chunking.ignorePatterns;

  // Upgrade run.
  const embeddedBefore = f.embedded();
  const up = await run(f);
  assert.ok(!up.logs.some((m) => m.includes('Skipping svc')), 'svc (unchanged sha) is not skipped');
  assert.ok(up.logs.some((m) => m.includes(`Re-indexing svc — indexable file types changed (source set v1 → v${SOURCE_SET_VERSION})`)), 'svc re-index reason logged');
  const staleOf = (repo: string) => up.stale.filter((s) => s.repoName === repo).map((s) => s.filePath).sort();
  assert.deepEqual(staleOf('svc'), [SVC_MJS], 'svc: only the .mjs is re-chunked');
  assert.deepEqual(staleOf('web'), [WEB_MJS, 'src/c.ts'].sort(), 'web: the edited file and the .mjs, nothing else');

  const svcAfter = await repoChunks(f, 'svc');
  const webAfter = await repoChunks(f, 'web');
  const svcMjs = svcAfter.filter((c) => c.filePath === SVC_MJS);
  const webNew = webAfter.filter((c) => c.filePath === WEB_MJS || c.filePath === 'src/c.ts');
  assert.ok(svcMjs.length > 0 && webAfter.some((c) => c.filePath === WEB_MJS), 'both .mjs files chunked');
  assert.deepEqual(
    svcAfter.map((c) => c.id).sort(),
    [...svcBefore.map((c) => c.id), ...svcMjs.map((c) => c.id)].sort(),
    'svc: old chunks + .mjs chunks, nothing lost',
  );
  assert.deepEqual(
    webAfter.filter((c) => !webNew.includes(c)).map((c) => c.id).sort(),
    webBefore.filter((c) => c.filePath !== 'src/c.ts').map((c) => c.id).sort(),
    'web: untouched files carried forward',
  );
  assert.equal(f.embedded() - embeddedBefore, svcMjs.length + webNew.length, 'only the new chunks are embedded');

  for (const [q, path] of [['copyAssetsToDist', SVC_MJS], ['buildStepRunner', WEB_MJS], ['deltaNew', 'src/c.ts']]) {
    assert.ok((await f.search(q)).some((c) => c.filePath === path), `${q} searchable by keyword`);
  }
  assert.ok(!(await f.search('deltaOld')).some((c) => c.content.includes('deltaOld')), 'edited file\'s old content gone');
  if (!side) {
    assert.equal((await f.rows()).length, svcAfter.length + webAfter.length, 'vector rows = chunk files');
  }
  for (const repo of ['svc', 'web']) {
    const meta = await readMeta(f, repo);
    assert.equal(meta.sourceSetVersion, SOURCE_SET_VERSION, `${repo}: sourceSetVersion stamped`);
    assert.ok((repo === 'svc' ? SVC_MJS : WEB_MJS) in (meta.files ?? {}), `${repo}: fileIndex has the .mjs`);
  }

  // Case b: the next run skips both as unchanged.
  const next = await run(f);
  assert.ok(next.logs.some((m) => m.includes('Skipping svc — unchanged')), 'svc skipped next run');
  assert.ok(next.logs.some((m) => m.includes('Skipping web — unchanged')), 'web skipped next run');
}

describe('source set version — files that become indexable get indexed', () => {
  it('flag off: one full walk indexes only the newly indexable (and edited) files, then repos skip again', async (t) => {
    await withKbFixture(t, (f) => scenario(f, false));
  });

  it('side index on: the same', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, (f) => scenario(f, true)));
  });
});
