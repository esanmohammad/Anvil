/**
 * ZoektGrep against a scripted gRPC server (grpc-js) standing in for
 * zoekt-webserver: the exact request sent, the mapping of every Zoekt answer
 * and gRPC status to a typed error, deadlines, cancellation reaching the
 * server, the concurrency gate, and reconnecting after the server comes back.
 * zoekt-live.test.ts runs the same paths against the real zoekt-webserver.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Server, ServerCredentials, status, type ServerUnaryCall, type sendUnaryData } from '@grpc/grpc-js';
import {
  BusyError, CANCEL_DRAIN_MS, GrepError, GrepTimeoutError, RANKED_MAX_MATCHES, RepoNotIndexedError, TIMEOUT_GRACE_MS, ZoektGrep, translateQuery, scopeQuery,
  folderFromSource, zoektGrepOptionsFromEnv,
} from '../zoekt/index.js';
import type { ZoektQ } from '../zoekt/proto.js';
import { decodeSearchRequest, freePort, pb } from './_zoekt.js';

type Handler = (req: Buffer, call: ServerUnaryCall<Buffer, Buffer>, cb: sendUnaryData<Buffer>) => void;

class FakeZoekt {
  server: Server | null = null;
  search: Handler = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
  list: Handler = (_r, _c, cb) => cb(null, pb.listResponse([['github.com/acme/alpha', '/data/sources/alpha'], ['beta', '/idx/beta/.git']]));
  requests: Buffer[] = [];
  cancelled = 0;
  inFlight = 0;
  constructor(readonly port: number) {}
  async start(): Promise<void> {
    const s = new Server();
    const wrap = (h: () => Handler, record: boolean) => (call: ServerUnaryCall<Buffer, Buffer>, cb: sendUnaryData<Buffer>) => {
      if (record) this.requests.push(call.request);
      this.inFlight++;
      let done = false;
      call.on('cancelled', () => { this.cancelled++; if (!done) { done = true; this.inFlight--; } });
      h()(call.request, call, (err, value) => { if (!done) { done = true; this.inFlight--; } cb(err, value); });
    };
    s.register('/zoekt.webserver.v1.WebserverService/Search', wrap(() => this.search, true), (b: Buffer) => b, (b: Buffer) => b, 'unary');
    s.register('/zoekt.webserver.v1.WebserverService/List', wrap(() => this.list, false), (b: Buffer) => b, (b: Buffer) => b, 'unary');
    await new Promise<void>((res, rej) => s.bindAsync(`127.0.0.1:${this.port}`, ServerCredentials.createInsecure(), (e) => (e ? rej(e) : res())));
    this.server = s;
  }
  stop(): void { this.server?.forceShutdown(); this.server = null; }
}

const fail = (code: number, details: string) => Object.assign(new Error(details), { code, details });
const isErr = (code: string) => (e: unknown) => e instanceof GrepError && e.code === code;

describe('ZoektGrep against a scripted server', () => {
  let fake: FakeZoekt;
  let grep: ZoektGrep;
  before(async () => {
    fake = new FakeZoekt(await freePort());
    await fake.start();
    grep = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, timeoutMs: 5_000 });
  });
  after(() => { grep.close(); fake.stop(); });

  it('sends the structured query with the match cap (+1 per shard) and the time left as MaxWallTime', async () => {
    fake.requests = [];
    await grep.search({ pattern: 'say "hi" \\ -x', repos: ['alpha', 'beta'], paths: ['src/'], languages: ['golang'], contextLines: 2 });
    const sent = decodeSearchRequest(fake.requests[0]);
    const t = translateQuery({ pattern: 'say "hi" \\ -x', paths: ['src/'], languages: ['golang'], contextLines: 2 });
    assert.deepEqual(sent.query, scopeQuery(t, ['beta', 'github.com/acme/alpha']));
    assert.deepEqual(sent.opts, { shardMaxMatchCount: 1_000_001, totalMaxMatchCount: 1_000_000, chunkMatches: 1, numContextLines: 2 });
    assert.ok(sent.maxWallTimeMs > 4_000 && sent.maxWallTimeMs <= 5_000, `MaxWallTime ${sent.maxWallTimeMs}`);
  });

  it('maps folders to Zoekt names from List (source directory, else the name)', async () => {
    assert.equal(folderFromSource('/data/sources/alpha', 'github.com/acme/alpha'), 'alpha');
    assert.equal(folderFromSource('/idx/beta/.git', 'beta'), 'beta');
    assert.equal(folderFromSource('', 'github.com/acme/gamma'), 'gamma');
    fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 13: 1 }, [pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\n', 1, [[1, 1]]]])]));
    const r = await grep.search({ pattern: 'x' });
    assert.equal(r.files[0].repo, 'alpha');
    assert.equal(r.files[0].commit, 'c0ffee');
  });

  it('refuses a folder Zoekt has not indexed', async () => {
    await assert.rejects(grep.search({ pattern: 'x', repos: ['alpha', 'nope'] }), (e) => e instanceof RepoNotIndexedError && e.code === 'repo_not_indexed' && e.repos.join() === 'nope');
  });

  it('turns an answer cut by Zoekt\'s wall time into a timeout with partial totals', async () => {
    const files = [pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\nx\n', 1, [[1, 1], [2, 2]]]]), pb.fileMatch('beta', 'b.go', [['x\n', 4, [[4, 4]]]])];
    for (const stats of [{ 11: 3 }, { 9: 12 }]) { // shards_skipped, files_skipped
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse(stats, files));
      await assert.rejects(grep.search({ pattern: 'x' }), (e) => e instanceof GrepTimeoutError && e.code === 'timeout'
        && JSON.stringify(e.partialTotals) === JSON.stringify({ matches: 3, files: 2, repos: 2 }) && /at least 3 matches in 2 files across 2 repos/.test(e.message));
    }
  });

  it('above the match cap: a capped answer with lower bounds; at or below it, exact, and a skip below it is the wall time', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, maxMatches: 3 });
    const two = pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\nx\n', 1, [[1, 1], [2, 2]]]]);
    const one = (path: string) => pb.fileMatch('beta', path, [['x\n', 4, [[4, 4]]]]);
    try {
      fake.requests = [];
      // One above the cap: Zoekt stopped (files skipped), the counts it found are lower bounds.
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 9: 7 }, [two, one('b.go'), one('c.go')]));
      const over = await g.search({ pattern: 'x' });
      assert.deepEqual([over.capped, over.maxMatches, over.totals], [true, 3, { matches: 4, files: 3, repos: 2 }]);
      assert.deepEqual(decodeSearchRequest(fake.requests[0]).opts, { shardMaxMatchCount: 4, totalMaxMatchCount: 3, chunkMatches: 1 });
      // Exactly at the cap, and one below: exact.
      for (const files of [[two, one('b.go')], [two]]) {
        fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, files));
        const r = await g.search({ pattern: 'x' });
        assert.equal(r.capped, false);
        assert.equal(r.totals.matches, files.length === 2 ? 3 : 2);
      }
      // At the cap with files skipped: no cap can stop Zoekt there, so it is the wall time.
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 9: 1 }, [two, one('b.go')]));
      await assert.rejects(g.search({ pattern: 'x' }), (e) => e instanceof GrepTimeoutError && e.partialTotals?.matches === 3);
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('holds the slot CANCEL_DRAIN_MS after cancelling a search Zoekt was running, and not after an answer', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, concurrency: 1, queue: 2, timeoutMs: 10_000 });
    const arrived: number[] = [];
    let answer = false;
    fake.search = (_r, _c, cb) => { arrived.push(Date.now()); if (answer) cb(null, pb.searchResponse({}, [])); };
    try {
      // Cancelled at its deadline: the next search reaches Zoekt only after the drain.
      const t0 = Date.now();
      const timedOut = g.search({ pattern: 'a' }, { timeoutMs: 100 });
      const next = g.search({ pattern: 'b' }, { timeoutMs: 100 + TIMEOUT_GRACE_MS + CANCEL_DRAIN_MS + 2_000 });
      await assert.rejects(timedOut, (e) => e instanceof GrepTimeoutError && e.partialTotals === null);
      const settled = Date.now();
      assert.ok(settled - t0 < 100 + TIMEOUT_GRACE_MS + 1_000, 'the caller gets its answer at the deadline, not after the drain');
      answer = true;
      await next;
      assert.equal(arrived.length, 2);
      assert.ok(arrived[1] - settled >= CANCEL_DRAIN_MS - 50, `next search started ${arrived[1] - settled} ms after the cancel`);
      // Cancelled because the caller went away: the same.
      answer = false;
      const ctrl = new AbortController();
      const gone = g.search({ pattern: 'c' }, { signal: ctrl.signal });
      await new Promise((r) => setTimeout(r, 100));
      answer = true;
      const after = g.search({ pattern: 'd' });
      ctrl.abort();
      await assert.rejects(gone, isErr('aborted'));
      const abortedAt = Date.now();
      await after;
      assert.ok(arrived[3] - abortedAt >= CANCEL_DRAIN_MS - 50, `next search started ${arrived[3] - abortedAt} ms after the cancel`);
      // Answered: the slot goes back at once.
      const a = g.search({ pattern: 'e' });
      const b = g.search({ pattern: 'f' });
      await Promise.all([a, b]);
      assert.ok(arrived[5] - arrived[4] < 500, `${arrived[5] - arrived[4]} ms`);
      assert.equal(g.gate.running, 0);
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('refuses an answer over maxReplyBytes unread (reply_too_large, "narrow the search") and holds the slot CANCEL_DRAIN_MS', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, concurrency: 1, queue: 2, maxReplyBytes: 1_000_000 });
    const arrived: number[] = [];
    // Any bytes: the client refuses them from the gRPC length prefix, before decoding.
    fake.search = (_r, _c, cb) => { arrived.push(Date.now()); cb(null, arrived.length === 1 ? Buffer.alloc(2_000_000, 1) : pb.searchResponse({}, [])); };
    try {
      const big = g.search({ pattern: 'a' });
      const next = g.search({ pattern: 'b' });
      await assert.rejects(big, (e) => isErr('reply_too_large')(e)
        && (e as Error).message === 'Matches too large to return: Zoekt\'s answer is 2 MB, over the 1 MB reply limit. Narrow the search with repos, paths or languages, or a more specific pattern.');
      const settled = Date.now();
      await next;
      assert.ok(arrived[1] - settled >= CANCEL_DRAIN_MS - 50, `next search started ${arrived[1] - settled} ms after the refusal`);
      // Zoekt's own RESOURCE_EXHAUSTED is not ours: zoekt_error.
      fake.search = (_r, _c, cb) => cb(fail(status.RESOURCE_EXHAUSTED, 'quota'));
      await assert.rejects(g.search({ pattern: 'c' }), (e) => isErr('zoekt_error')(e) && /RESOURCE_EXHAUSTED: quota/.test((e as Error).message));
      assert.throws(() => new ZoektGrep({ maxReplyBytes: 0 }), RangeError);
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('maxFiles: Zoekt returns that many files first; above the cap (Stats.MatchCount) that is the answer, at or below it every file, in a second call only when needed', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, maxMatches: 3 });
    const two = pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\nx\n', 1, [[1, 1], [2, 2]]]]);
    const one = (path: string) => pb.fileMatch('beta', path, [['x\n', 4, [[4, 4]]]]);
    const docs = () => fake.requests.map((r) => decodeSearchRequest(r).opts.maxDocDisplayCount ?? 0);
    try {
      // Above the cap by Zoekt's Stats (match_count 13, file_count 5), though the 1 file returned has 2: capped, one call.
      fake.requests = [];
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 13: 9, 5: 6, 9: 4 }, [two]));
      const over = await g.search({ pattern: 'x' }, { maxFiles: 1 });
      assert.deepEqual([over.capped, over.totals, over.files.map((f) => f.path)], [true, { matches: 9, files: 6, repos: 1 }, ['a.go']]);
      assert.deepEqual(docs(), [1]);
      // At the cap, every file returned (file_count 2): exact, one call.
      fake.requests = [];
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 13: 3, 5: 2 }, [two, one('b.go')]));
      const whole = await g.search({ pattern: 'x' }, { maxFiles: 2 });
      assert.deepEqual([whole.capped, whole.totals], [false, { matches: 3, files: 2, repos: 2 }]);
      assert.deepEqual(docs(), [2]);
      // At the cap, 1 of 2 files returned: a second call without a display cap gives every file, exact.
      fake.requests = [];
      fake.search = (req, _c, cb) => cb(null, decodeSearchRequest(req).opts.maxDocDisplayCount
        ? pb.searchResponse({ 13: 3, 5: 2 }, [two])
        : pb.searchResponse({ 13: 3, 5: 2 }, [two, one('b.go')]));
      const second = await g.search({ pattern: 'x' }, { maxFiles: 1 });
      assert.deepEqual([second.capped, second.totals, second.files.map((f) => f.path)], [false, { matches: 3, files: 2, repos: 2 }, ['a.go', 'b.go']]);
      assert.deepEqual(docs(), [1, 0]);
      // Below the cap, cut by the wall time in the first call: a timeout with Zoekt's counts, no second call.
      fake.requests = [];
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 13: 2, 5: 2, 11: 1 }, [one('b.go')]));
      await assert.rejects(g.search({ pattern: 'x' }, { maxFiles: 1 }), (e) => e instanceof GrepTimeoutError && JSON.stringify(e.partialTotals) === JSON.stringify({ matches: 2, files: 2, repos: 1 }));
      assert.deepEqual(docs(), [1]);
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('maxFiles over the reply limit: one file decides, above the cap a capped answer; at or below it every file of the repos first by name that fit (whole repos), then of a one-shard repo over the limit by itself its first ranked files (none across shards); totals from Stats and List with the query; the slot is held CANCEL_DRAIN_MS either way', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, concurrency: 1, queue: 2, maxMatches: 3, maxReplyBytes: 1_000_000 });
    const one = pb.fileMatch('beta', 'b.go', [['x\n', 4, [[4, 4]]]]);
    const two = pb.fileMatch('github.com/acme/alpha', 'a.go', [['x\n', 1, [[1, 1]]]]);
    const big = Buffer.alloc(2_000_000, 1); // over the limit: refused from its length prefix
    const scopeOf = (req: Buffer): string[] | null => {
      const and = (decodeSearchRequest(req).query as unknown as { and: Array<Record<string, unknown>> }).and;
      return (and.find((q) => 'repoSet' in q)?.repoSet as string[] | undefined) ?? null;
    };
    const sent = () => fake.requests.map((r) => `${scopeOf(r)?.join('+') ?? 'all'}:${decodeSearchRequest(r).opts.maxDocDisplayCount ?? 0}`);
    const list = fake.list;
    const listed: ZoektQ[] = [];
    try {
      for (const [matchCount, showFits, betaShards] of [[9, false, 1], [3, false, 1], [3, true, 1], [3, false, 2]] as const) {
        fake.requests = [];
        listed.length = 0;
        fake.list = (req, _c, cb) => { listed.push(decodeSearchRequest(req).query); cb(null, pb.listResponse([['github.com/acme/alpha', '/data/sources/alpha'], ['beta', '/idx/beta/.git', betaShards]])); };
        // Every file at once is over the limit; the files to show are too unless showFits; alpha alone fits; beta alone does not, its first ranked file does.
        fake.search = (req, _c, cb) => {
          const n = decodeSearchRequest(req).opts.maxDocDisplayCount as number | undefined;
          const scope = scopeOf(req);
          const stats = { 13: matchCount, 5: 7 };
          if (scope === null) return cb(null, n === 1 ? pb.searchResponse(stats, [one]) : n && showFits ? pb.searchResponse(stats, [one, two]) : big);
          if (scope.join() === 'github.com/acme/alpha') return cb(null, n ? big : pb.searchResponse({ 13: 1, 5: 1 }, [two]));
          return cb(null, n ? pb.searchResponse({ 13: 2, 5: 6 }, [one]) : big);
        };
        const first = g.search({ pattern: 'x' }, { maxFiles: 50 });
        const next = g.search({ pattern: 'y' }, { maxFiles: 50 });
        const r = await first;
        if (matchCount > 3) {
          assert.deepEqual([r.capped, r.totals.matches, r.files.map((f) => f.path), r.replyLimited], [true, 9, ['b.go'], undefined]);
          assert.deepEqual(sent(), ['all:50', 'all:1']);
        } else {
          // Exact totals: matches and files from Zoekt's Stats, repos from List with the search's own query.
          const files = betaShards === 1 ? ['alpha/a.go', 'beta/b.go'] : ['alpha/a.go'];
          assert.deepEqual([r.capped, r.totals, r.files.map((f) => `${f.repo}/${f.path}`).sort(), r.replyLimited], [false, { matches: 3, files: 7, repos: 2 }, files, { repos: ['alpha', 'beta'], fewer: true, manyMatches: false }]);
          assert.deepEqual(listed, [scopeQuery(translateQuery({ pattern: 'x' }), null)]);
          // Whole repos by name (no display cut); beta over the limit by itself: its first ranked files when it is one shard.
          const pick = ['github.com/acme/alpha:0', 'beta:0', ...(betaShards === 1 ? ['beta:49'] : [])];
          assert.deepEqual(sent(), [...(showFits ? ['all:50', 'all:0'] : ['all:50', 'all:1']), ...pick], `${showFits} ${betaShards}`);
        }
        const settled = Date.now();
        fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
        await next;
        assert.ok(Date.now() - settled >= CANCEL_DRAIN_MS - 50, `the next search was answered ${Date.now() - settled} ms after the first settled`);
      }
    } finally {
      g.close();
      fake.list = list;
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('above RANKED_MAX_MATCHES with every file fetched (one repo that fits): the head in score, repo, path order, not the first by path', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, maxReplyBytes: 1_000_000 });
    // Zoekt lists a.go first; the top-scored files are d.go and e.go (the most matches: d.go and c.go).
    const file = (path: string, n: number, score: number) => pb.fileMatch('beta', path, [[`${'x\n'.repeat(n)}`, 1, Array.from({ length: n }, (_, i) => [i + 1, i + 1] as [number, number])]], score);
    const all = [file('a.go', 1, 3), file('b.go', 1, 1), file('c.go', 3, 2), file('d.go', 5, 5), file('e.go', 2, 4)];
    const list = fake.list;
    fake.list = (_r, _c, cb) => cb(null, pb.listResponse([['beta', '/idx/beta/.git']]));
    fake.search = (req, _c, cb) => {
      const n = decodeSearchRequest(req).opts.maxDocDisplayCount as number | undefined;
      cb(null, pb.searchResponse({ 13: RANKED_MAX_MATCHES + 5, 5: 5 }, n ? all.slice(0, n) : all));
    };
    try {
      const r = await g.search({ pattern: 'x' }, { maxFiles: 2 });
      assert.deepEqual([r.capped, r.totals, r.files.map((f) => `${f.path}:${f.matchCount}`), r.replyLimited],
        [false, { matches: RANKED_MAX_MATCHES + 5, files: 5, repos: 1 }, ['d.go:5', 'e.go:2', 'a.go:1', 'c.go:3', 'b.go:1'], undefined]);
    } finally {
      g.close();
      fake.list = list;
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('one file alone over the reply limit: the totals of an answer cut to one match (MaxMatchDisplayCount 1, no context), the files that fit (here none); refused when that is over it too, or above the cap', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, maxMatches: 3, maxReplyBytes: 1_000_000 });
    const one = pb.fileMatch('beta', 'b.go', [['x\n', 4, [[4, 4]]]]);
    const sent = () => fake.requests.map((r) => decodeSearchRequest(r).opts);
    try {
      for (const [maxFiles, matchCount, oneMatchFits] of [[50, 3, true], [1, 3, true], [50, 3, false], [50, 9, true]] as const) {
        fake.requests = [];
        fake.search = (req, _c, cb) => cb(null, decodeSearchRequest(req).opts.maxMatchDisplayCount === 1 && oneMatchFits ? pb.searchResponse({ 13: matchCount, 5: 2 }, [one]) : Buffer.alloc(2_000_000, 1));
        const run = g.search({ pattern: 'x', contextLines: 2 }, { maxFiles });
        if (oneMatchFits && matchCount <= 3) {
          const r = await run;
          assert.deepEqual([r.capped, r.totals, r.files, r.replyLimited], [false, { matches: 3, files: 2, repos: 2 }, [], { repos: ['alpha', 'beta'], fewer: true, manyMatches: false }]);
        } else {
          await assert.rejects(run, (e) => isErr('reply_too_large')(e) && /^Matches too large to return: Zoekt's answer is 2 MB, over the 1 MB reply limit\./.test((e as Error).message));
          assert.equal(sent().length, 3);
        }
        const counts = sent()[maxFiles === 1 ? 1 : 2];
        assert.deepEqual([counts.maxDocDisplayCount, counts.maxMatchDisplayCount, counts.numContextLines], [1, 1, undefined], `${maxFiles} ${matchCount} ${oneMatchFits}`);
      }
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('a repo list over the reply limit says so (the setting to raise), not "matches too large"', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, maxReplyBytes: 100_000 });
    const list = fake.list;
    fake.list = (_r, _c, cb) => cb(null, Buffer.alloc(600_000, 1));
    try {
      await assert.rejects(g.search({ pattern: 'x' }, { maxFiles: 50 }), (e) => isErr('zoekt_error')(e)
        && (e as Error).message === 'Zoekt\'s repo list is 0.6 MB, over the 0.1 MB reply limit (CODE_SEARCH_GREP_MAX_REPLY_BYTES): raise the limit.');
    } finally {
      g.close();
      fake.list = list;
    }
  });

  it('reports crashed or still-loading shards instead of a short answer', async () => {
    fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({ 3: 1 }, [pb.fileMatch('beta', 'b.go', [['x\n', 1, [[1, 1]]]])]));
    await assert.rejects(grep.search({ pattern: 'x' }), isErr('index_incomplete'));
  });

  it('refuses a file without a match position (a regex Zoekt reduced to "every file")', async () => {
    fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, [[...pb.b(3, 'a.go'), ...pb.b(4, 'beta')]]));
    await assert.rejects(grep.search({ pattern: '(?:)', regex: true }), isErr('empty_match_regex'));
    await assert.rejects(grep.search({ pattern: 'x' }), isErr('zoekt_error'));
  });

  it('maps gRPC errors: the regex parser message for a regex, zoekt_error otherwise', async () => {
    fake.search = (_r, _c, cb) => cb(fail(status.INVALID_ARGUMENT, 'error parsing regexp: missing closing ): `(`'));
    await assert.rejects(grep.search({ pattern: '(', regex: true }), (e) => isErr('invalid_regex')(e) && (e as Error).message === 'error parsing regexp: missing closing ): `(`');
    await assert.rejects(grep.search({ pattern: '(' }), isErr('zoekt_error'));
    fake.search = (_r, _c, cb) => cb(fail(status.INTERNAL, 'boom'));
    await assert.rejects(grep.search({ pattern: 'x' }), (e) => isErr('zoekt_error')(e) && /INTERNAL: boom/.test((e as Error).message));
    fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
  });

  it('times out at the client deadline when Zoekt does not answer, and the server sees the cancel', async () => {
    fake.search = () => { /* never answers */ };
    const before0 = fake.cancelled;
    const t0 = Date.now();
    await assert.rejects(grep.search({ pattern: 'x' }, { timeoutMs: 200 }), (e) => e instanceof GrepTimeoutError && e.partialTotals === null);
    const ms = Date.now() - t0;
    assert.ok(ms >= 200 + TIMEOUT_GRACE_MS - 50 && ms < 200 + TIMEOUT_GRACE_MS + 1500, `${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fake.cancelled, before0 + 1);
  });

  it('cancels a running search when the caller goes away', async () => {
    fake.search = () => { /* never answers */ };
    const ctrl = new AbortController();
    const before0 = fake.cancelled;
    const p = grep.search({ pattern: 'x' }, { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 100));
    ctrl.abort();
    await assert.rejects(p, isErr('aborted'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fake.cancelled, before0 + 1);
    assert.equal(fake.inFlight, 0);
  });

  it('runs at most `concurrency` searches, queues `queue`, answers busy beyond, and drops a cancelled waiter', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, concurrency: 2, queue: 1, timeoutMs: 10_000 });
    const pending: Array<() => void> = [];
    fake.search = (_r, _c, cb) => pending.push(() => cb(null, pb.searchResponse({}, [])));
    try {
      const a = g.search({ pattern: 'a' });
      const b = g.search({ pattern: 'b' });
      const ctrl = new AbortController();
      const c = g.search({ pattern: 'c' }, { signal: ctrl.signal });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(g.gate.running, 2);
      assert.equal(g.gate.waiting, 1);
      assert.equal(fake.inFlight, 2);
      await assert.rejects(g.search({ pattern: 'd' }), (e) => e instanceof BusyError);
      ctrl.abort();
      await assert.rejects(c, isErr('aborted'));
      assert.equal(g.gate.waiting, 0);
      const e = g.search({ pattern: 'e' });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(fake.inFlight, 2, 'e waits for a slot');
      pending.splice(0).forEach((f) => f());
      await Promise.all([a, b]);
      await new Promise((r) => setTimeout(r, 100));
      pending.splice(0).forEach((f) => f());
      await e;
      assert.equal(g.gate.running, 0);
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('counts queue wait in the time budget', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}`, concurrency: 1, queue: 1, timeoutMs: 10_000 });
    let release!: () => void;
    fake.search = (_r, _c, cb) => { release = () => cb(null, pb.searchResponse({}, [])); };
    try {
      const a = g.search({ pattern: 'a' });
      await new Promise((r) => setTimeout(r, 100));
      const t0 = Date.now();
      await assert.rejects(g.search({ pattern: 'b' }, { timeoutMs: 100 }), (e) => e instanceof GrepTimeoutError && e.partialTotals === null);
      assert.ok(Date.now() - t0 < 1_000, 'stops waiting at the budget, not at budget + grace');
      release();
      await a;
    } finally {
      g.close();
      fake.search = (_r, _c, cb) => cb(null, pb.searchResponse({}, []));
    }
  });

  it('fails fast when the server is down and connects again as soon as it is back', async () => {
    fake.stop();
    const t0 = Date.now();
    await assert.rejects(grep.search({ pattern: 'x' }), isErr('zoekt_unavailable'));
    await assert.rejects(grep.search({ pattern: 'x' }), isErr('zoekt_unavailable'));
    assert.ok(Date.now() - t0 < 2_000, 'no waiting for the deadline');
    await fake.start();
    const t1 = Date.now();
    const r = await grep.search({ pattern: 'x' });
    assert.equal(r.totals.files, 0);
    assert.ok(Date.now() - t1 < 1_000, `reconnected in ${Date.now() - t1} ms`);
  });

  it('reports a List from a server still loading its shards', async () => {
    const g = new ZoektGrep({ addr: `127.0.0.1:${fake.port}` });
    const list = fake.list;
    fake.list = (_r, _c, cb) => cb(null, pb.listResponse([['beta', '/x/beta']], 1));
    try {
      await assert.rejects(g.search({ pattern: 'x' }), isErr('index_incomplete'));
    } finally {
      fake.list = list;
      g.close();
    }
  });

  it('reads its settings from the environment', () => {
    const defaults = { addr: undefined, concurrency: 4, timeoutMs: 10_000, maxMatches: 1_000_000, maxReplyBytes: 128 * 1024 * 1024 };
    assert.deepEqual(zoektGrepOptionsFromEnv({}), defaults);
    assert.deepEqual(
      zoektGrepOptionsFromEnv({ CODE_SEARCH_ZOEKT_ADDR: 'zoekt:6070', CODE_SEARCH_GREP_CONCURRENCY: '2', CODE_SEARCH_GREP_TIMEOUT_MS: '2500', CODE_SEARCH_GREP_MAX_MATCHES: '250000', CODE_SEARCH_GREP_MAX_REPLY_BYTES: '8000000' }),
      { addr: 'zoekt:6070', concurrency: 2, timeoutMs: 2500, maxMatches: 250_000, maxReplyBytes: 8_000_000 },
    );
    assert.deepEqual(zoektGrepOptionsFromEnv({ CODE_SEARCH_GREP_CONCURRENCY: '0', CODE_SEARCH_GREP_TIMEOUT_MS: 'x', CODE_SEARCH_GREP_MAX_MATCHES: '-5', CODE_SEARCH_GREP_MAX_REPLY_BYTES: '1.5' }), defaults);
  });
});
