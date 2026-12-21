/**
 * `ref` on read_file, list_tree and grep_code:
 * the real tools on a real zoekt-webserver pair (the main index and the ref
 * engine), a RefCache over bare origins on disk (_ref-fixture.ts), no
 * network. Skipped with the reason when the Zoekt binaries are missing.
 * The property test prints its seed (rerun with PROPERTY_SEED=<seed>).
 */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REF_LIMITS, RefCache, RefError, type RefLease, type RefRequest, type RefStore } from '../ref-cache.js';
import { handleFileTool, refNote, setRefStore } from '../tools/files.js';
import { handleGrepTool } from '../tools/grep.js';
import { registry } from '../observability/metrics.js';
import type { ServerContext } from '../server.js';
import { ZOEKT_BIN, ZOEKT_SKIP_REASON, git, indexRepo, makeRepo, propertySeed, rng, startZoekt, tmpDir, type ZoektServer } from './_zoekt.js';
import { FakeGitHub, ORG, addRepo, fakeCreds, makeRefFixture, type RefFixture } from './_ref-fixture.js';

const SAVED = { ...REF_LIMITS };
const SEED = propertySeed();
type Result = { content: Array<{ text: string }>; isError?: boolean };
const text = (r: Result): string => r.content[0].text;
const GiB = 1024 ** 3;

const ctx: ServerContext = {
  projectName: 'ref-tools', directoryPath: null, indexReady: false, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
};

const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_REF_ZOEKT_ADDR'];

describe('ref on the file tools and grep_code', { skip: ZOEKT_SKIP_REASON }, () => {
  const stash: Record<string, string | undefined> = {};
  let fx: RefFixture;
  let gh: FakeGitHub;
  let cache: RefCache;
  let mainZoekt: ZoektServer;
  let refZoekt: ZoektServer;
  let mainIdx: string;
  let leasesOpen = 0;
  const sha = (repo: string, k: 'm1' | 'm2' | 'f1' | 'same') => fx.repos.get(repo)!![k];

  /** The cache, counting the leases not yet released. */
  const counting: RefStore = {
    async acquire(req: RefRequest, signal?: AbortSignal): Promise<RefLease> {
      const lease = await cache.acquire(req, signal);
      leasesOpen++;
      let done = false;
      return { ...lease, release: () => { if (!done) { done = true; leasesOpen--; } lease.release(); } };
    },
  };

  before(async () => {
    Object.assign(REF_LIMITS, SAVED);
    for (const k of ENV_KEYS) stash[k] = process.env[k];
    fx = makeRefFixture(tmpDir('rt-'), ['alpha', 'beta']);
    // gamma's clone has the feature branch checked out: there it is the default branch.
    addRepo(fx, 'gamma');
    addRepo(fx, 'delta', {
      'many.txt': Array.from({ length: 400 }, (_, i) => `BUDGETWORD number ${i + 1}`).join('\n') + '\n',
      // Zoekt scores a whole-word match above three partial-word ones (test 9).
      'order/cnt.txt': 'orderwordx orderwordx orderwordx\n',
      'order/word.txt': 'an orderword here\n',
    });
    git(fx.repos.get('gamma')!.clone, 'checkout', '-q', 'feature/a/b');
    // Branches and tags only some repos have.
    const a = fx.repos.get('alpha')!;
    git(a.work, 'checkout', '-q', '-b', 'alpha-only', 'main');
    writeFileSync(join(a.work, 'alpha-only.txt'), 'ALPHA_ONLY_TEXT\n');
    git(a.work, 'add', '-A'); git(a.work, 'commit', '-q', '-m', 'A1');
    git(a.work, 'push', '-q', a.bare, 'alpha-only');
    git(a.work, 'checkout', '-q', '-b', 'sym', 'main');
    symlinkSync('../../outside.txt', join(a.work, 'link-out'));
    symlinkSync('a.txt', join(a.work, 'link-in'));
    git(a.work, 'add', '-A'); git(a.work, 'commit', '-q', '-m', 'sym');
    git(a.work, 'push', '-q', a.bare, 'sym');
    git(a.work, 'checkout', '-q', '-b', 'big', 'main');
    writeFileSync(join(a.work, 'big.txt'), Array.from({ length: 4500 }, (_, i) => `line ${i + 1} BIGWORD`).join('\n') + '\n');
    git(a.work, 'add', '-A'); git(a.work, 'commit', '-q', '-m', 'big');
    git(a.work, 'push', '-q', a.bare, 'big');
    git(a.work, 'checkout', '-q', 'main');
    // Clones only the 11-repo test names.
    for (let i = 1; i <= 8; i++) makeRepo(fx.root, `g${i}`, { 'a.txt': 'x\n' }, { origin: `https://github.com/${ORG}/g${i}.git` });

    mainIdx = tmpDir('rt-main-');
    for (const f of ['alpha', 'beta', 'gamma', 'delta']) indexRepo(mainIdx, join(fx.root, f));
    mainZoekt = await startZoekt(mainIdx, 4);
    const cacheDir = join(fx.tmp, 'cache');
    mkdirSync(join(cacheDir, 'zoekt'), { recursive: true });
    refZoekt = await startZoekt(join(cacheDir, 'zoekt'), 0);
    gh = new FakeGitHub(fx);
    cache = new RefCache({
      dir: cacheDir, creds: fakeCreds('none'), client: gh, zoektAddr: refZoekt.addr, fileLimit: 2097152,
      serverUrl: fx.serverUrl, zoektOn: true, zoektBin: ZOEKT_BIN.gitIndex!, statfs: async () => ({ bavail: 100 * GiB, bsize: 1 }), log: () => {},
    });
    await cache.start();
    setRefStore(counting);
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    process.env.CODE_SEARCH_SOURCES_DIR = fx.root;
    process.env.CODE_SEARCH_ZOEKT_ADDR = mainZoekt.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = mainIdx;
    process.env.CODE_SEARCH_REF_ZOEKT_ADDR = refZoekt.addr;
  });

  after(async () => {
    setRefStore(null);
    for (const k of ENV_KEYS) {
      if (stash[k] === undefined) delete process.env[k];
      else process.env[k] = stash[k];
    }
    cache?.close();
    await mainZoekt?.stop();
    await refZoekt?.stop();
    Object.assign(REF_LIMITS, SAVED);
    if (fx) rmSync(fx.tmp, { recursive: true, force: true });
    if (mainIdx) rmSync(mainIdx, { recursive: true, force: true });
  });

  beforeEach(() => { gh.calls.length = 0; });
  after(() => { assert.equal(leasesOpen, 0, 'every lease is released'); });

  const file = async (tool: 'read_file' | 'list_tree', args: Record<string, unknown>): Promise<Result> => (await handleFileTool(tool, args, ctx)) as Result;
  const grepCall = async (args: Record<string, unknown>): Promise<Result> => (await handleGrepTool('grep_code', args, ctx)) as Result;
  const ok = (r: Result): string => { assert.notEqual(r.isError, true, text(r)); return text(r); };
  const err = (r: Result, re: RegExp): string => { assert.equal(r.isError, true, text(r)); assert.match(text(r), re); return text(r); };
  const insertAt = (out: string, index: number, line: string): string => { const l = out.split('\n'); l.splice(index, 0, line); return l.join('\n'); };
  const defaultNote = (ref: string, repo: string) => refNote(ref, { kind: 'default', folder: repo, commit: sha(repo, 'm2') });

  // ---------------------------------------------------------------------------
  it('1. a ref that names the default branch: today\'s answer plus exactly one Note line, at the stated place', async () => {
    const m2 = sha('alpha', 'm2');
    const rf = ok(await file('read_file', { repo: 'alpha', path: 'a.txt' }));
    const lt = ok(await file('list_tree', { repo: 'alpha' }));
    const gr = ok(await grepCall({ pattern: 'two', repos: 'alpha' }));
    assert.match(rf.split('\n')[2], /^Commit: [0-9a-f]{40} · \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.match(rf.split('\n')[3], /^Link: /);
    assert.match(lt.split('\n')[2], /^Link: /);
    for (const ref of ['main', 'HEAD', 'refs/heads/main', 'heads/main', m2.slice(0, 7), m2]) {
      const note = defaultNote(ref, 'alpha');
      assert.equal(note, `Note: ref "${ref}" is the default branch of alpha: served at the indexed commit ${m2}.`);
      assert.equal(ok(await file('read_file', { repo: 'alpha', path: 'a.txt', ref })), insertAt(rf, 4, note), `read_file ${ref}`);
      assert.equal(ok(await file('list_tree', { repo: 'alpha', ref })), insertAt(lt, 3, note), `list_tree ${ref}`);
      assert.equal(ok(await grepCall({ pattern: 'two', repos: 'alpha', ref })), insertAt(gr, 2, note), `grep_code ${ref}`);
    }
    assert.equal(gh.calls.length, 0, 'no API call');
  });

  it('2. a branch that differs: the branch\'s bytes, tree and matches, with permalinks at its commit', async () => {
    const f1 = sha('alpha', 'f1');
    const rf = ok(await file('read_file', { repo: 'alpha', path: 'branch-only.txt', ref: 'feature/a/b' }));
    assert.equal(rf.split('\n')[0], '# alpha/branch-only.txt');
    assert.match(rf.split('\n')[2], new RegExp(`^Commit: ${f1} · \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$`));
    assert.equal(rf.split('\n')[3], `Link: https://github.com/acme/alpha/blob/${f1}/branch-only.txt#L1`);
    assert.equal(rf.split('\n')[4], `Note: ref "feature/a/b" of alpha is commit ${f1}.`);
    assert.match(rf, /\n\n1\tBRANCH_ONLY_TEXT$/);
    err(await file('read_file', { repo: 'alpha', path: 'default-only.txt', ref: 'feature/a/b' }), /^read_file: /);
    // The default branch has "two" in a.txt; the lightweight tag v1 (M1) has "one".
    assert.match(ok(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: 'v1' })), /\n\n1\tone$/);
    assert.match(ok(await file('read_file', { repo: 'alpha', path: 'a.txt' })), /\n\n1\ttwo$/);
    // The annotated tag gives the peeled commit; a short SHA is resolved by the API.
    assert.match(ok(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: 'v2' })), new RegExp(`Note: ref "v2" of alpha is commit ${f1}\\.`));
    assert.match(ok(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: f1.slice(0, 7) })), new RegExp(`commit ${f1}\\.`));

    const lt = ok(await file('list_tree', { repo: 'alpha', ref: 'feature/a/b' }));
    assert.match(lt, /\nnewdir\/\n/);
    assert.doesNotMatch(lt, /default-only\.txt/);
    assert.match(lt, new RegExp(`Link: https://github\\.com/acme/alpha/tree/${f1}\n`));

    const g = ok(await grepCall({ pattern: 'BRANCH_ONLY_TEXT', repos: 'alpha', ref: 'feature/a/b' }));
    assert.match(g, /^Found 1 match in 1 file across 1 repo for "BRANCH_ONLY_TEXT" \(showing 1 file\)\ntruncated: no\n/);
    assert.ok(g.includes(`Note: ref "feature/a/b" of alpha is commit ${f1}.`));
    assert.ok(g.includes('### alpha/branch-only.txt (1 match)'), g);
    assert.ok(g.includes(`https://github.com/acme/alpha/blob/${f1}/branch-only.txt#L1`), g);
    assert.doesNotMatch(g, /@/);
    assert.match(ok(await grepCall({ pattern: 'DEFAULT_ONLY_TEXT', repos: 'alpha', ref: 'feature/a/b' })), /^Found 0 matches in 0 files across 0 repos/);
    assert.match(ok(await grepCall({ pattern: 'DEFAULT_ONLY_TEXT', repos: 'alpha' })), /^Found 1 match in 1 file/);
  });

  it('3. grep_code: ref without repos, and with more than 10 repos, give the exact errors', async () => {
    err(await grepCall({ pattern: 'x', ref: 'main' }), /^grep_code: "ref" needs "repos": a branch, tag or commit is looked up per repo\.$/);
    const names = ['alpha', 'beta', 'gamma', ...Array.from({ length: 8 }, (_, i) => `g${i + 1}`)];
    assert.equal(names.length, 11);
    err(await grepCall({ pattern: 'x', ref: 'main', repos: names }), /^grep_code: "ref" can be given with at most 10 repos \(11 named\)\.$/);
    assert.equal(gh.calls.length, 0);
  });

  it('4. several repos: default and branch together on the ref engine; unknown refs are notes, or an error when every repo is unknown', async () => {
    const f1a = sha('alpha', 'f1');
    const f1g = fx.repos.get('gamma')!.f1;
    // gamma's clone has the feature branch checked out: there it is its default branch.
    const g = ok(await grepCall({ pattern: 'BRANCH_ONLY_TEXT', repos: ['alpha', 'gamma'], ref: 'feature/a/b' }));
    assert.match(g, /^Found 2 matches in 2 files across 2 repos for "BRANCH_ONLY_TEXT" \(showing 2 files\)\ntruncated: no\n/);
    assert.ok(g.includes(`Note: ref "feature/a/b" is the default branch of gamma: served at the indexed commit ${f1g}.`), g);
    assert.ok(g.includes(`Note: ref "feature/a/b" of alpha is commit ${f1a}.`), g);
    assert.ok(g.includes('### alpha/branch-only.txt (1 match)') && g.includes('### gamma/branch-only.txt (1 match)'), g);
    assert.doesNotMatch(g, /@[0-9a-f]{40}/);
    // beta has no alpha-only branch: a note, and alpha is searched.
    const partial = ok(await grepCall({ pattern: 'ALPHA_ONLY_TEXT', repos: ['alpha', 'beta'], ref: 'alpha-only' }));
    assert.ok(partial.includes('Note: beta has no branch, tag or commit "alpha-only" (GitHub): not searched.'), partial);
    assert.match(partial, /^Found 1 match in 1 file across 1 repo/);
    err(await grepCall({ pattern: 'x', repos: ['beta', 'gamma'], ref: 'alpha-only' }),
      /^grep_code: beta has no branch, tag or commit "alpha-only" \(GitHub\): not searched\. gamma has no branch, tag or commit "alpha-only" \(GitHub\): not searched\.$/);
  });

  it('5. a symlink in the branch pointing outside the repo is refused; a .. path is refused', async () => {
    const t = err(await file('read_file', { repo: 'alpha', path: 'link-out', ref: 'sym' }), /outside the repo: refused/);
    assert.doesNotMatch(t, /Note:/);
    err(await file('list_tree', { repo: 'alpha', path: 'link-out', ref: 'sym' }), /outside the repo: refused/);
    const inside = ok(await file('read_file', { repo: 'alpha', path: 'link-in', ref: 'sym' }));
    assert.match(inside, /symlink to a\.txt/);
    assert.match(inside, /Note: ref "sym" of alpha is commit [0-9a-f]{40}\./);
    err(await file('read_file', { repo: 'alpha', path: '../beta/a.txt', ref: 'sym' }), /leaves the repo root/);
    err(await file('list_tree', { repo: 'alpha', path: '../..', ref: 'sym' }), /leaves the repo root/);
  });

  it('errors: unknown ref, invalid ref, busy and still-fetching texts carry the tool name', async () => {
    err(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: 'nope' }), /^read_file: unknown ref "nope" in acme\/alpha: GitHub has no branch, tag or commit of that name\. The default branch is main\.$/);
    err(await file('list_tree', { repo: 'alpha', ref: 'a..b' }), /^list_tree: "a\.\.b" is not a valid branch, tag or commit name\.$/);
    err(await grepCall({ pattern: 'x', repos: 'alpha', ref: 'a b' }), /^grep_code: "a b" is not a valid branch, tag or commit name\.$/);
    err(await file('read_file', { repo: 'nope', path: 'a.txt', ref: 'main' }), /^read_file: Unknown repo "nope"/);
    const refuse = (code: ConstructorParameters<typeof RefError>[0], message: string): RefStore => ({ acquire: async () => { throw new RefError(code, message); } });
    setRefStore(refuse('busy', 'busy: 2 refs are being fetched and 16 are waiting. Retry shortly.'));
    err(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: 'x' }), /^read_file: busy: 2 refs are being fetched and 16 are waiting\. Retry shortly\.$/);
    setRefStore(refuse('index_failed', 'indexing x of alpha failed: boom. read_file and list_tree work at this ref; retry grep later.'));
    err(await grepCall({ pattern: 'x', repos: 'alpha', ref: 'x' }), /^grep_code: indexing x of alpha failed: boom\. read_file and list_tree work at this ref; retry grep later\.$/);
    setRefStore(counting);
  });

  it('a lease is released when the call fails, and a slow lease holds neither the time limit nor a slot', async () => {
    const seen: string[] = [];
    let release = 0;
    const slow: RefStore = {
      async acquire(req) {
        seen.push(req.ref);
        await new Promise((r) => setTimeout(r, 250));
        const lease = await cache.acquire(req);
        return { ...lease, release: () => { release++; lease.release(); } };
      },
    };
    setRefStore(slow);
    try {
      const { FILE_LIMITS } = await import('../tools/files.js');
      const saved = FILE_LIMITS.timeoutMs;
      FILE_LIMITS.timeoutMs = 150; // shorter than the lease wait
      try {
        ok(await file('read_file', { repo: 'alpha', path: 'a.txt', ref: 'v1' }));
        err(await file('read_file', { repo: 'alpha', path: 'nope.txt', ref: 'v1' }), /^read_file: /);
      } finally { FILE_LIMITS.timeoutMs = saved; }
      assert.deepEqual(seen, ['v1', 'v1']);
      assert.equal(release, 2, 'released after the success and after the error');
    } finally { setRefStore(counting); }
  });

  it('1c. grep_code releases every lease when one acquire of the second step fails and another resolves late', async () => {
    let open = 0;
    const mk = (folder: string, tree: boolean) => {
      open++;
      let done = false;
      const sha = 'c'.repeat(40);
      return {
        target: tree ? { kind: 'tree' as const, folder, commit: sha, dir: join(fx.root, folder), zoektFolder: `${folder}@${sha}` } : { kind: 'default' as const, folder, commit: sha },
        release: () => { if (!done) { done = true; open--; } },
      };
    };
    const fake: RefStore = {
      async acquire(req: RefRequest): Promise<RefLease> {
        if (!req.tree) return mk(req.folder, req.folder === 'alpha');
        if (req.folder === 'gamma') throw new Error('boom');
        await new Promise((r) => setTimeout(r, 150));
        return mk(req.folder, true);
      },
    };
    setRefStore(fake);
    try {
      const out = await grepCall({ pattern: 'one', repos: ['alpha', 'gamma', 'beta'], ref: 'feature/a/b' });
      assert.equal(out.isError, true, text(out));
      assert.match(text(out), /boom/);
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(open, 0, 'a lease acquired after the failure was never released');
    } finally { setRefStore(counting); }
  });

  it('1b. the default-branch Note is outside the maxTokens budget: same content lines as without a ref, at every budget around the cut', async () => {
    const dropNote = (out: string) => out.split('\n').filter((l) => !/^Note: ref /.test(l));
    let cut = 0;
    for (let maxTokens = 1000; maxTokens <= 1700; maxTokens += 3) {
      const args = { pattern: 'BUDGETWORD', repos: 'delta', maxTokens };
      const plain = ok(await grepCall(args));
      const at = ok(await grepCall({ ...args, ref: 'main' }));
      const noteLines = at.split('\n').filter((l) => /^Note: ref /.test(l));
      assert.equal(noteLines.length, 1, `maxTokens ${maxTokens}`);
      assert.deepEqual(dropNote(at), plain.split('\n'), `maxTokens ${maxTokens}: the ref answer is the plain answer plus the Note`);
      if (/truncated|cut/i.test(plain)) cut++;
    }
    assert.ok(cut > 0, 'some budgets cut the answer (the edge is exercised)');
  });

  it('6. property: a branch with the default tree but another commit (the tree path) answers like the default branch', async () => {
    const r = rng(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
    const words = ['one', 'two', 'ONE', 'DEFAULT_ONLY', 'package', 'main', 'txt', 'a', 'o', 'x', 'nothing-here', 'DEFAULT_ONLY_TEXT'];
    const regexes = ['t.o', '^pack', 'ma(in)?', '[a-z]+$', 'DEFAULT_.*', '\\bone\\b', 'o|x'];
    const m2 = sha('alpha', 'm2');
    const sameSha = sha('alpha', 'same');
    assert.notEqual(m2, sameSha);
    const normal = (out: string): string => out.split(sameSha).join('<COMMIT>').split(m2).join('<COMMIT>')
      .split('\n').filter((l) => !/^Note: ref /.test(l)).join('\n');
    const fail = (msg: string) => `seed ${SEED}: ${msg}`;
    for (let i = 0; i < 100; i++) {
      const kind = pick(['read_file', 'list_tree', 'grep_code', 'grep_code'] as const);
      let args: Record<string, unknown>;
      if (kind === 'read_file') {
        args = { repo: 'alpha', path: pick(['a.txt', 'src/main.go', 'default-only.txt', 'nope.txt', 'src', '..']) };
        if (r() < 0.3) args.startLine = 1 + Math.floor(r() * 2);
        if (r() < 0.2) args.endLine = 1 + Math.floor(r() * 3);
      } else if (kind === 'list_tree') {
        args = { repo: 'alpha' };
        if (r() < 0.5) args.path = pick(['', 'src', 'nope']);
        if (r() < 0.5) args.depth = 1 + Math.floor(r() * 3);
        if (r() < 0.3) args.includeFiles = r() < 0.5;
        if (r() < 0.3) args.maxEntries = 1 + Math.floor(r() * 4);
      } else {
        const regex = r() < 0.4;
        args = { repos: 'alpha', pattern: regex ? pick(regexes) : pick(words) };
        if (regex) args.regex = true;
        if (r() < 0.5) args.caseSensitive = r() < 0.5;
        if (r() < 0.4) args.paths = pick(['*.txt', 'src/**', '*.go', 'a.txt']);
        if (r() < 0.3) args.languages = pick(['Go', 'go', 'Text', 'nothing']);
        if (r() < 0.4) args.mode = pick(['lines', 'files']);
        if (r() < 0.4) args.contextLines = Math.floor(r() * 3);
      }
      const call = (a: Record<string, unknown>) => (kind === 'grep_code' ? grepCall(a) : file(kind, a));
      const plain = await call(args);
      const at = await call({ ...args, ref: 'same' });
      assert.equal(at.isError === true, plain.isError === true, fail(`${kind} ${JSON.stringify(args)}: error differs\n${text(plain)}\n${text(at)}`));
      assert.equal(normal(text(at)), normal(text(plain)), fail(`${kind} ${JSON.stringify(args)}`));
      if (plain.isError !== true) assert.ok(text(at).includes(`Note: ref "same" of alpha is commit ${sameSha}.`), fail(`${kind} ${JSON.stringify(args)}: note`));
    }
  });

  it('7. reading ranges at a ref and joining them equals the file at that commit', async () => {
    const big = git(fx.repos.get('alpha')!.work, 'show', 'big:big.txt');
    const rows: string[] = [];
    for (let start = 1; start <= 4500; start += 1500) {
      const out = ok(await file('read_file', { repo: 'alpha', path: 'big.txt', ref: 'big', startLine: start, endLine: start + 1499 }));
      const body = out.slice(out.indexOf('\n\n') + 2);
      for (const l of body.split('\n')) rows.push(l.slice(l.indexOf('\t') + 1));
    }
    assert.equal(rows.join('\n') + '\n', big);
  });

  it('8. metrics: ref_cache counts default, hit and miss', async () => {
    const count = (outcome: string): number => Number(new RegExp(`code_search_queries_total\\{mode="ref_cache",outcome="${outcome}"\\} (\\d+)`).exec(registry.render())?.[1] ?? 0);
    const before = { d: count('default'), h: count('hit'), m: count('miss') };
    ok(await file('read_file', { repo: 'beta', path: 'a.txt', ref: 'main' }));
    assert.equal(count('default'), before.d + 1);
    ok(await file('read_file', { repo: 'beta', path: 'a.txt', ref: 'v2' }));
    assert.equal(count('miss'), before.m + 1);
    ok(await file('read_file', { repo: 'beta', path: 'a.txt', ref: 'v2' }));
    assert.equal(count('hit'), before.h + 1);
  });

  it('9. grep_code orders files by Zoekt score, on the default branch and at a ref, in both modes', async () => {
    const headings = (out: string) => out.split('\n').filter((l) => l.startsWith('### '));
    const want = ['### delta/order/word.txt (1 match)', '### delta/order/cnt.txt (3 matches)'];
    for (const mode of ['files', 'lines']) {
      const args = { pattern: 'orderword', repos: 'delta', mode };
      assert.deepEqual(headings(ok(await grepCall(args))), want, `${mode}, default branch`);
      assert.deepEqual(headings(ok(await grepCall({ ...args, ref: 'feature/a/b' }))), want, `${mode}, ref engine`);
    }
  });
});
