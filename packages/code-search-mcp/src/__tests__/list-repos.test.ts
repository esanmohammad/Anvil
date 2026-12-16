/**
 * list_repos pages and filters. At org scale the whole list (1,686 repos with
 * descriptions, ~124k tokens) is far over an agent's tool-result limit, so it
 * returns one page in name order, says how to get the next, and narrows by words
 * matched against name, role, domain and description.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
      startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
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

// ---------------------------------------------------------------------------
// Clones as the repo set: folder names, GitHub suffix, sort by push
// ---------------------------------------------------------------------------

/** A committed clone `<root>/<folder>` on branch main; `origin` and the committer date are optional. */
function clone(root: string, folder: string, opts: { origin?: string; date?: string } = {}): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.ts'), `export const x = '${folder}';\n`);
  const env = { ...process.env, ...(opts.date ? { GIT_COMMITTER_DATE: opts.date, GIT_AUTHOR_DATE: opts.date } : {}) };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe', env });
  git('init', '-q', '-b', 'main');
  if (opts.origin) git('remote', 'add', 'origin', opts.origin);
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).trim();
}
let metaWrites = 0;
const meta = (root: string, lines: string[]): void => {
  const path = join(root, '.repo-meta.tsv');
  writeFileSync(path, lines.join('\n') + '\n');
  // Each write gets its own mtime: the reader caches by it.
  const t = new Date(Date.now() + 10_000 * ++metaWrites);
  utimesSync(path, t, t);
};
const rowOf = (text: string, folder: string): string => text.split('\n').find((l) => l.startsWith(`- **${folder}**`)) ?? '';

describe('list_repos over the clone root', () => {
  let ws = '';
  const shas: Record<string, string> = {};
  const profile = async (project: string, folder: string, name = folder): Promise<void> => {
    const p: RepoProfile = {
      name, role: 'service', domain: 'd', description: `About ${folder}.`, technologies: [], exposes: [], consumes: [], entryPoints: [],
      profiledAt: '2026-12-06T00:00:00Z', profiledBy: 'test', fingerprintHash: folder,
    };
    await resolveStorage(project, resolvedKnowledgeConfig()).blobs.putJson(`${folder}/profile.json`, p);
  };

  before(async () => {
    ws = join(tmp, 'clones');
    shas.alpha = clone(ws, 'alpha', { origin: 'https://x-access-token:SECRET@github.com/acme/alpha.git', date: '2026-01-01T00:00:00Z' });
    shas.beta = clone(ws, 'beta', { origin: 'git@github.com:acme/beta.git', date: '2026-03-01T00:00:00Z' });
    shas.gamma = clone(ws, 'gamma', { origin: 'https://github.com/globex/gamma', date: '2026-02-01T00:00:00Z' });
    shas.delta = clone(ws, 'delta', { origin: 'https://github.com/acme/delta', date: '2026-04-01T00:00:00Z' });
    shas.plain = clone(ws, 'plain', { date: '2026-06-15T00:00:00Z' });
    mkdirSync(join(ws, 'empty'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: join(ws, 'empty') });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/empty'], { cwd: join(ws, 'empty') });
    shas.pair = clone(ws, 'contoso__pair', { origin: 'https://github.com/contoso/pair', date: '2025-06-01T00:00:00Z' });
    await profile('clones', 'alpha', '@acme/alpha');
    await profile('clones', 'beta');
    await profile('clones', 'contoso__pair');
    await profile('clones', 'gone-folder');   // profiled, but no clone any more
  });

  it('lists the clones by folder name, with the profile when present and a GitHub suffix', async () => {
    const { text } = await list({}, ctx('clones', ws));
    assert.deepEqual(names(text), ['alpha', 'beta', 'contoso__pair', 'delta', 'empty', 'gamma', 'plain']);
    assert.match(text, /^# Indexed Repos \(7\)\n/);
    assert.equal(rowOf(text, 'alpha'), `- **alpha** — service | d | About alpha. · acme/alpha · branch main · commit ${shas.alpha.slice(0, 7)} · https://github.com/acme/alpha`);
    assert.equal(rowOf(text, 'delta'), `- **delta** (unknown) · acme/delta · branch main · commit ${shas.delta.slice(0, 7)} · https://github.com/acme/delta`);
    assert.equal(rowOf(text, 'plain'), '- **plain** (unknown)');
    assert.match(rowOf(text, 'empty'), /^- \*\*empty\*\* \(.+?\) · acme\/empty · branch main · https:\/\/github\.com\/acme\/empty$/);
    assert.doesNotMatch(text, /SECRET|x-access-token|@acme|gone-folder/);
  });

  it('shows the push time from the sync file when there is one', async () => {
    meta(ws, ['alpha\tacme/alpha\t2026-12-01T10:00:00Z']);
    const { text } = await list({}, ctx('clones', ws));
    assert.match(rowOf(text, 'alpha'), / · pushed 2026-12-01T10:00:00Z · https:\/\/github\.com\/acme\/alpha$/);
    assert.doesNotMatch(rowOf(text, 'beta'), /pushed/);
  });

  it('sorts by push: newest first by default, oldest first on request, ties by name, unknown last both ways', async () => {
    meta(ws, [
      'alpha\tacme/alpha\t2026-05-01T00:00:00Z',
      'beta\tacme/beta\t2026-09-01T00:00:00Z',
      'delta\tacme/delta\t2026-05-01T00:00:00Z',          // ties alpha
      'gamma\tglobex/gamma\tnull',                      // null: no push time
      'plain\tacme/plain\tnot-a-date',                    // malformed: no push time
      'broken line without tabs',
      'ghost\tacme/ghost\t2026-12-31T00:00:00Z',          // stale: no clone
      '\tacme/x\t2026-01-01T00:00:00Z',                   // empty folder
    ]);
    // gamma, plain and the pair fall back to their commit time; the empty repo has none.
    const newest = await list({ sort: 'pushed' }, ctx('clones', ws));
    assert.deepEqual(names(newest.text), ['beta', 'plain', 'alpha', 'delta', 'gamma', 'contoso__pair', 'empty']);
    assert.match(newest.text, /^# Indexed Repos \(7, by last push, newest first, 3 repos have no push time from the last sync: sorted by their last commit time\)/);
    assert.doesNotMatch(newest.text, /ghost/);
    const oldest = await list({ sort: 'pushed', direction: 'asc' }, ctx('clones', ws));
    assert.deepEqual(names(oldest.text), ['contoso__pair', 'gamma', 'alpha', 'delta', 'plain', 'beta', 'empty']);
    assert.match(oldest.text, /by last push, oldest first/);
  });

  it('falls back to the last commit time for repos the sync did not list, and says so', async () => {
    meta(ws, ['alpha\tacme/alpha\t2026-05-01T00:00:00Z']);
    const { text } = await list({ sort: 'pushed' }, ctx('clones', ws));
    assert.deepEqual(names(text), ['plain', 'alpha', 'delta', 'beta', 'gamma', 'contoso__pair', 'empty']);
    assert.match(text, /5 repos have no push time from the last sync: sorted by their last commit time/);
    assert.match(rowOf(text, 'delta'), / · last commit 2026-04-01T00:00:00Z · https:/);
    assert.match(rowOf(text, 'alpha'), / · pushed 2026-05-01T00:00:00Z · /);
    assert.doesNotMatch(rowOf(text, 'empty'), /pushed|last commit|commit /);
  });

  it('does not run the commit-time fallback unless sorting by push', async () => {
    meta(ws, ['alpha\tacme/alpha\t2026-05-01T00:00:00Z']);
    const { text } = await list({}, ctx('clones', ws));
    assert.doesNotMatch(text, /last commit|no push time/);
  });

  it('sorts by name, either way', async () => {
    const desc = await list({ sort: 'name', direction: 'desc' }, ctx('clones', ws));
    assert.deepEqual(names(desc.text), ['plain', 'gamma', 'empty', 'delta', 'contoso__pair', 'beta', 'alpha']);
    assert.match(desc.text, /by name, descending/);
    const asc = await list({ direction: 'asc' }, ctx('clones', ws));
    assert.deepEqual(names(asc.text), ['alpha', 'beta', 'contoso__pair', 'delta', 'empty', 'gamma', 'plain']);
    assert.match(asc.text, /by name, ascending/);
  });

  it('pages across a page boundary while sorted by push', async () => {
    meta(ws, ['alpha\tacme/alpha\t2026-05-01T00:00:00Z', 'beta\tacme/beta\t2026-09-01T00:00:00Z', 'delta\tacme/delta\t2026-07-01T00:00:00Z']);
    const first = await list({ sort: 'pushed', limit: 2 }, ctx('clones', ws));
    assert.deepEqual(names(first.text), ['beta', 'delta']);
    assert.match(first.text, /offset=2/);
    const second = await list({ sort: 'pushed', limit: 2, offset: 2 }, ctx('clones', ws));
    assert.deepEqual(names(second.text), ['plain', 'alpha']);
  });

  it('matches the query against org/repo', async () => {
    assert.deepEqual(names((await list({ query: 'globex/gamma' }, ctx('clones', ws))).text), ['gamma']);
    assert.deepEqual(names((await list({ query: 'contoso' }, ctx('clones', ws))).text), ['contoso__pair']);
  });

  it('rereads the sync file when it changes', async () => {
    meta(ws, ['alpha\tacme/alpha\t2026-01-01T00:00:00Z']);
    assert.match((await list({}, ctx('clones', ws))).text, /pushed 2026-01-01T00:00:00Z/);
    meta(ws, ['alpha\tacme/alpha\t2026-02-02T00:00:00Z']);
    assert.match((await list({}, ctx('clones', ws))).text, /pushed 2026-02-02T00:00:00Z/);
  });

  it('without a clone root lists the profile folders, by folder name', async () => {
    const saved = process.env.CODE_SEARCH_SOURCES_DIR;
    delete process.env.CODE_SEARCH_SOURCES_DIR;
    try {
      const { text } = await list({}, ctx('clones', null));
      assert.deepEqual(names(text), ['alpha', 'beta', 'contoso__pair', 'gone-folder']);
      assert.doesNotMatch(text, / · /);
    } finally {
      if (saved !== undefined) process.env.CODE_SEARCH_SOURCES_DIR = saved;
    }
  });
});

describe('list_repos arguments and tools/list', () => {
  const props = (): string[] => Object.keys(registerProfileTools().find((t) => t.name === 'list_repos')!.inputSchema.properties).sort();
  const withFlag = (value: string | undefined, fn: () => void | Promise<void>) => async () => {
    const saved = process.env.CODE_SEARCH_FILE_TOOLS;
    if (value === undefined) delete process.env.CODE_SEARCH_FILE_TOOLS; else process.env.CODE_SEARCH_FILE_TOOLS = value;
    try { await fn(); } finally { if (saved === undefined) delete process.env.CODE_SEARCH_FILE_TOOLS; else process.env.CODE_SEARCH_FILE_TOOLS = saved; }
  };

  it('lists sort and direction only with CODE_SEARCH_FILE_TOOLS=1', withFlag('1', () => {
    assert.deepEqual(props(), ['direction', 'limit', 'offset', 'query', 'sort']);
    const p = registerProfileTools().find((t) => t.name === 'list_repos')!.inputSchema.properties as Record<string, any>;
    assert.deepEqual(p.sort.enum, ['name', 'pushed']);
    assert.deepEqual(p.direction.enum, ['asc', 'desc']);
  }));

  it('hides them with the flag off, but still validates and serves them', withFlag(undefined, async () => {
    assert.deepEqual(props(), ['limit', 'offset', 'query']);
    assert.equal((await list({ sort: 'size' })).isError, true);
    assert.match((await list({ sort: 'size' })).text, /"sort" must be one of: name, pushed/);
    assert.equal((await list({ direction: 'up' })).isError, true);
    const ok = await list({ sort: 'name', direction: 'desc', limit: 3 });
    assert.equal(ok.isError, false);
    assert.deepEqual(names(ok.text), ALL.slice(-3).reverse());
  }));

  it('leaves get_repo_profile and the other list_repos properties untouched', withFlag('1', () => {
    const tools = registerProfileTools();
    assert.deepEqual(tools.map((t) => t.name), ['list_repos', 'get_repo_profile']);
    assert.equal(tools[0].description.startsWith('List indexed repos with their role, domain and description'), true);
  }));
});
