/**
 * A GitHub-shaped HTTP server on 127.0.0.1 for the credentials, client and
 * list_commits tests. Status codes and headers follow what the real API
 * answers; the content is synthetic. It verifies App JWTs against a key pair made here, counts calls,
 * and has switches for the failures the client must survive.
 */

import { execFileSync } from 'node:child_process';
import { createHash, createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeCommit {
  sha: string;
  authorName: string;
  authorEmail: string;
  message: string;
  /** ISO committer date. */
  date: string;
  /** Files the commit touches (for the path filter). */
  paths?: string[];
  parents?: string[];
}

/** A pull request as the GraphQL queries read it (get_pull_request, get_commit_pull_requests). */
export interface FakePull {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft?: boolean;
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  author?: string | null;
  mergedBy?: string | null;
  baseRefName?: string;
  headRefName?: string;
  /** nameWithOwner of the head repo; null = a deleted fork. Default: the repo itself. */
  headRepository?: string | null;
  mergeCommit?: string | null;
  body?: string | null;
  reviewDecision?: string | null;
  labels?: string[];
  reviews?: Array<{ author: string; state: string; submittedAt: string }>;
  comments?: number;
  reviewThreads?: number;
  commits?: number;
  additions?: number;
  deletions?: number;
  /** Default: the length of `files`. */
  changedFiles?: number;
  files?: Array<{ path: string; additions: number; deletions: number; changeType: string }>;
  /** Files totalCount when more than `files` (the query asks for the first 100). */
  filesTotal?: number;
  /** Issues the pull request closes. */
  closing?: Array<{ number: number; title: string; state: string; repo: string; labels?: string[] }>;
}

/** An issue or pull request a description names (issueOrPullRequest). */
export interface FakeIssue { number: number; kind: 'issue' | 'pull'; title: string; state: string; labels?: string[] }

export interface FakeRepo {
  /** Newest first. */
  commits: FakeCommit[];
  /** Branch and tag names to the commit they name. */
  refs: Record<string, string>;
  empty?: boolean;
  /**
   * A local git repository that answers instead of `commits` and `refs`:
   * refs, commit lists (git log, with its history simplification for a path),
   * commit files with patches (git diff from the first parent, renames
   * detected), blobs and GraphQL file ids all come from it.
   */
  git?: string;
  /** GraphQL: default branch name (default main). */
  defaultBranch?: string;
  /** GraphQL: pull requests by number. */
  pulls?: FakePull[];
  /** GraphQL: pull request numbers per commit SHA (associatedPullRequests; listed in ascending number). */
  commitPulls?: Record<string, number[]>;
  /** GraphQL: issues and pull requests a description can name, besides `pulls`. */
  issues?: FakeIssue[];
}

/** One repo of an org's GraphQL listing (POST /graphql). */
export interface FakeGraphRepo {
  name: string;
  /** Default-branch commit; null = no default branch (defaultBranchRef null). */
  oid: string | null;
  branch?: string;
  archived?: boolean;
  empty?: boolean;
  /** Defaults to now. */
  pushedAt?: string;
  committedDate?: string;
}

/** Replies of github-graphql-shapes.json by name. */
export type ShapeName = 'rateLimited200' | 'rateLimited403' | 'secondaryLimit' | 'secondaryLimitNoRetryAfter' | 'badCredentials' | 'serverError' | 'orgNotFound';

export interface FakeGraph {
  /** Repos by org (looked up case-insensitively). An org not here answers NOT_FOUND. */
  orgs: Map<string, FakeGraphRepo[]>;
  /** Nodes per page (the query asks for 100; tests page with fewer). */
  pageSize: number;
  /** rateLimit: points per page, the window's limit, points used, its reset (ms). */
  cost: number;
  limit: number;
  used: number;
  resetAt: number;
  /** Replies (fixture shapes, or any reply) given to the next GraphQL calls instead of the listing, one per call. */
  inject: Array<ShapeName | Reply>;
  /** Called before each listing page is answered (page index from 0, org): a test may change state or revoke tokens there. */
  onPage?: (page: number, org: string) => void;
  /** GraphQL calls answered, with their variables. */
  calls: Array<{ org: string; after: string | null }>;
}

export interface FakeCall { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }
export interface Reply { status: number; headers?: Record<string, string>; body?: unknown; destroy?: boolean }

export interface FakeGitHub {
  url: string;
  calls: FakeCall[];
  /** Repos by "org/repo" (case as in the URL). */
  repos: Map<string, FakeRepo>;
  /** App installation ids by org (an org not listed answers 404). */
  installations: Map<string, number>;
  privateKeyPem: string;
  publicKey: KeyObject;
  /** Claims of every JWT seen, in order. */
  jwts: Array<{ header: any; payload: any; valid: boolean }>;
  /** Bodies of every access_tokens request. */
  mintBodies: unknown[];
  /** Permissions each installation id grants (GET /app/installations/{id}); one not listed grants contents, metadata, pull_requests and issues at read. A token request for a permission it does not grant answers 422. */
  grants: Map<number, Record<string, string>>;
  /** Permissions of each minted token: GraphQL without pull_requests answers 403, and a query for issues without issues answers a FORBIDDEN error. */
  tokenPermissions: Map<string, Record<string, string>>;
  /** Minted tokens, in order; only the last one is valid after revokeAll(). */
  tokens: string[];
  /** Static tokens that are accepted besides the minted ones. */
  acceptedTokens: Set<string>;
  /** Lifetime of a minted token. */
  tokenTtlMs: number;
  /** Clock the expires_at of tokens is computed from. */
  now: () => number;
  /** Answer this call with a reply instead of the normal route (return undefined to go on). */
  intercept?: (call: FakeCall) => Reply | undefined;
  /** x-ratelimit-* headers on every answer. */
  rate: { remaining: number; reset: number };
  delayMs: number;
  /** POST /graphql state. */
  graph: FakeGraph;
  /** Files per page of a git-backed commit's file list (GitHub: 300). */
  filesPerPage: number;
  /** A git-backed commit file listed without its patch (GitHub leaves it out for large or binary diffs). */
  dropPatch?: (sha: string, filename: string) => boolean;
  /** Tokens minted so far stop being valid. */
  revokeAll(): void;
  count(pathPrefix: string): number;
  close(): Promise<void>;
}

export const sha = (seed: string | number): string => createHash('sha1').update(`fake-${seed}`).digest('hex');

/** `n` commits, newest first, one per hour back from `endIso`. */
export function history(n: number, opts: { endIso?: string; author?: (i: number) => [string, string]; message?: (i: number) => string; paths?: (i: number) => string[] } = {}): FakeCommit[] {
  const end = Date.parse(opts.endIso ?? '2026-12-10T12:00:00Z');
  return Array.from({ length: n }, (_, i) => {
    const [authorName, authorEmail] = opts.author?.(i) ?? ['Ada Lovelace', 'ada@example.com'];
    return {
      sha: sha(i),
      authorName,
      authorEmail,
      message: opts.message?.(i) ?? `commit ${i}`,
      date: new Date(end - i * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      paths: opts.paths?.(i) ?? [],
    };
  });
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => ({ status, body, headers });

/** github-graphql-shapes.json (read from src: the build copies no JSON). */
export function graphqlShapes(): Record<string, any> {
  return JSON.parse(readFileSync(new URL('../../src/__tests__/fixtures/github-graphql-shapes.json', import.meta.url), 'utf-8'));
}

const cursorOf = (i: number): string => Buffer.from(`cursor:v2:${i}`).toString('base64');
const indexOf = (cursor: string | null | undefined): number => {
  if (!cursor) return 0;
  const m = /^cursor:v2:(\d+)$/.exec(Buffer.from(cursor, 'base64').toString());
  return m ? Number(m[1]) : 0;
};

export async function startFakeGitHub(): Promise<FakeGitHub> {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fake: FakeGitHub = {
    url: '',
    calls: [],
    repos: new Map(),
    installations: new Map(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
    jwts: [],
    mintBodies: [],
    grants: new Map(),
    tokenPermissions: new Map(),
    tokens: [],
    acceptedTokens: new Set(),
    tokenTtlMs: 3_600_000,
    now: Date.now,
    rate: { remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 },
    delayMs: 0,
    graph: { orgs: new Map(), pageSize: 100, cost: 1, limit: 5000, used: 0, resetAt: Date.now() + 3_600_000, inject: [], calls: [] },
    filesPerPage: 300,
    revokeAll() { this.tokens.length = 0; },
    count(prefix) { return this.calls.filter((c) => c.url.startsWith(prefix)).length; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };

  const grantsOf = (id: number): Record<string, string> => fake.grants.get(id) ?? { contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' };
  const checkJwt = (auth: string | undefined): boolean => {
    const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? '');
    if (!m) return false;
    const valid = createVerify('RSA-SHA256').update(`${m[1]}.${m[2]}`).verify(fake.publicKey, m[3], 'base64url');
    fake.jwts.push({ header: JSON.parse(Buffer.from(m[1], 'base64url').toString()), payload: JSON.parse(Buffer.from(m[2], 'base64url').toString()), valid });
    return valid;
  };

  function route(call: FakeCall): Reply {
    const [path, query = ''] = call.url.split('?');
    const seg = path.split('/').filter(Boolean).map(decodeURIComponent);
    const auth = call.headers.authorization as string | undefined;

    if (seg[0] === 'orgs' && seg[2] === 'installation') {
      if (!checkJwt(auth)) return json(401, { message: 'A JSON web token could not be decoded' });
      const id = fake.installations.get(seg[1]);
      return id === undefined ? json(404, { message: 'Not Found' }) : json(200, { id });
    }
    if (seg[0] === 'app' && seg[1] === 'installations' && seg.length === 3 && call.method === 'GET') {
      if (!checkJwt(auth)) return json(401, { message: 'A JSON web token could not be decoded' });
      return json(200, { id: Number(seg[2]), permissions: grantsOf(Number(seg[2])) });
    }
    if (seg[0] === 'app' && seg[1] === 'installations' && seg[3] === 'access_tokens' && call.method === 'POST') {
      if (!checkJwt(auth)) return json(401, { message: 'A JSON web token could not be decoded' });
      const permissions: Record<string, string> = JSON.parse(call.body || '{}').permissions ?? {};
      fake.mintBodies.push({ permissions });
      const have = grantsOf(Number(seg[2]));
      if (Object.keys(permissions).some((k) => !have[k] || (permissions[k] === 'write' && have[k] !== 'write'))) {
        return json(422, { message: 'The permissions requested are not granted to this installation.', documentation_url: 'https://docs.github.com/rest/apps/apps#create-an-installation-access-token-for-an-app' });
      }
      const token = `ghs_fake${fake.tokens.length + 1}_${sha(fake.tokens.length).slice(0, 12)}`;
      fake.tokens.push(token);
      fake.tokenPermissions.set(token, permissions);
      return json(201, { token, expires_at: new Date(fake.now() + fake.tokenTtlMs).toISOString() });
    }

    // Everything below needs a valid installation or static token.
    const token = /^Bearer (.+)$/.exec(auth ?? '')?.[1];
    const good = token !== undefined && (fake.acceptedTokens.has(token) || (fake.tokens.length > 0 && token === fake.tokens[fake.tokens.length - 1]));
    if (!good) return json(401, { message: 'Bad credentials' });

    if (seg[0] === 'graphql' && call.method === 'POST') {
      const have = fake.tokenPermissions.get(token);
      if (have && !have.pull_requests) return json(403, { message: 'Resource not accessible by integration' });
      if (have && !have.issues && /closingIssuesReferences|issueOrPullRequest/.test(call.body)) {
        return json(200, { data: null, errors: [{ type: 'FORBIDDEN', path: ['repository'], message: 'Resource not accessible by integration' }] });
      }
      return graphql(call);
    }
    if (seg[0] === 'repos' && (seg[3] === 'commits' || (seg[3] === 'git' && seg[4] === 'blobs'))) {
      const repo = fake.repos.get(`${seg[1]}/${seg[2]}`);
      if (!repo) return json(404, { message: 'Not Found' });
      if (repo.git) return gitRoute(repo.git, seg, new URLSearchParams(query), call);
      if (seg[3] === 'git') return json(404, { message: 'Not Found' });
      if (seg.length > 4) {
        const name = seg.slice(4).join('/');
        if (repo.empty) return json(409, { message: 'Git Repository is empty.' });
        const target = repo.refs[name]
          ?? repo.refs[name.replace(/^heads\//, '')]
          ?? repo.refs[name.replace(/^tags\//, '')]
          ?? (/^[0-9a-f]{7,40}$/i.test(name) ? repo.commits.find((c) => c.sha.startsWith(name.toLowerCase()))?.sha : undefined);
        if (!target) return json(422, { message: `No commit found for SHA: ${name}` });
        return { status: 200, body: target, headers: { 'content-type': 'text/plain' } };
      }
      if (repo.empty) return json(409, { message: 'Git Repository is empty.' });
      const q = new URLSearchParams(query);
      let list = repo.commits;
      const from = q.get('sha');
      if (from) {
        const start = repo.refs[from] ?? from;
        const at = list.findIndex((c) => c.sha === start);
        if (at < 0) return json(404, { message: 'Not Found' });
        list = list.slice(at);
      }
      const since = q.get('since');
      const until = q.get('until');
      const filterPath = q.get('path');
      list = list.filter((c) => (!since || Date.parse(c.date) >= Date.parse(since))
        && (!until || Date.parse(c.date) <= Date.parse(until))
        && (!filterPath || (c.paths ?? []).some((p) => p === filterPath || p.startsWith(`${filterPath}/`))));
      const perPage = Number(q.get('per_page') ?? 30);
      const page = Number(q.get('page') ?? 1);
      const slice = list.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (page * perPage < list.length) headers.link = `<${fake.url}/repos/${seg[1]}/${seg[2]}/commits?page=${page + 1}>; rel="next", <${fake.url}/repos/${seg[1]}/${seg[2]}/commits?page=${Math.ceil(list.length / perPage)}>; rel="last"`;
      return json(200, slice.map((c) => ({
        sha: c.sha,
        parents: (c.parents ?? []).map((p) => ({ sha: p })),
        commit: {
          author: { name: c.authorName, email: c.authorEmail, date: c.date },
          committer: { name: c.authorName, email: c.authorEmail, date: c.date },
          message: c.message,
        },
      })), headers);
    }
    return json(404, { message: 'Not Found' });
  }

  /** A git-backed repo's REST answers: refs, commit lists, commit files, blobs. */
  function gitRoute(dir: string, seg: string[], q: URLSearchParams, call: FakeCall): Reply {
    const git = (...a: string[]): string => execFileSync('git', a, { cwd: dir, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }).toString();
    const tryGit = (...a: string[]): string | null => { try { return git(...a); } catch { return null; } };
    const resolve = (name: string): string | null => {
      for (const n of [name, name.replace(/^heads\//, ''), name.replace(/^tags\//, '')]) {
        const out = tryGit('rev-parse', '--verify', '--quiet', `${n}^{commit}`);
        if (out) return out.trim();
      }
      return null;
    };
    if (seg[3] === 'git') {
      const id = seg[5] ?? '';
      const out = /^[0-9a-f]{40}$/.test(id) && tryGit('cat-file', '-t', id)?.trim() === 'blob' ? git('cat-file', 'blob', id) : null;
      return out === null ? json(404, { message: 'Not Found' }) : { status: 200, body: out, headers: { 'content-type': 'application/vnd.github.raw' } };
    }
    if (seg.length > 4) {
      const sha = resolve(seg.slice(4).join('/'));
      if (!sha) return json(422, { message: `No commit found for SHA: ${seg.slice(4).join('/')}` });
      if (String(call.headers.accept ?? '').includes('vnd.github.sha')) return { status: 200, body: sha, headers: { 'content-type': 'text/plain' } };
      const parents = git('rev-list', '--parents', '-n', '1', sha).trim().split(' ').slice(1);
      const status: Record<string, string> = { A: 'added', M: 'modified', D: 'removed', R: 'renamed', C: 'copied', T: 'changed' };
      const raw = parents.length > 0
        ? git('diff-tree', '-r', '-M', '--no-commit-id', '--name-status', '-z', parents[0], sha)
        : git('diff-tree', '-r', '--root', '--no-commit-id', '--name-status', '-z', sha);
      const parts = raw.split('\0').filter((x, i, all) => i < all.length - 1 || x !== '');
      const files: any[] = [];
      for (let i = 0; i < parts.length;) {
        const code = parts[i++][0];
        const from = parts[i++];
        const to = code === 'R' || code === 'C' ? parts[i++] : from;
        const diff = parents.length > 0
          ? git('diff', '-M', '-U3', parents[0], sha, '--', ...(from === to ? [to] : [from, to]))
          : git('diff', '-U3', git('hash-object', '-t', 'tree', '/dev/null').trim(), sha, '--', to);
        const at = diff.indexOf('\n@@');
        const patch = at >= 0 ? diff.slice(at + 1).replace(/\n$/, '') : undefined;
        files.push({ filename: to, status: status[code] ?? 'modified', ...(code === 'R' || code === 'C' ? { previous_filename: from } : {}), ...(patch !== undefined && !fake.dropPatch?.(sha, to) ? { patch } : {}) });
      }
      const page = Number(q.get('page') ?? 1);
      const per = fake.filesPerPage;
      const headers: Record<string, string> = {};
      if (page * per < files.length) headers.link = `<${fake.url}/repositories/1/commits/${sha}?page=${page + 1}>; rel="next"`;
      return json(200, { sha, parents: parents.map((p) => ({ sha: p })), files: files.slice((page - 1) * per, page * per) }, headers);
    }
    const from = resolve(q.get('sha') ?? 'HEAD');
    if (!from) return json(404, { message: 'Not Found' });
    const path = q.get('path');
    const out = git('log', '--format=%H%x00%P%x00%cI%x00%an%x00%ae%x00%B%x1e', from, ...(path ? ['--', path] : []));
    const list = out.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
      const [h, p, date, an, ae, body] = r.split('\0');
      return { h, p, date, an, ae, body };
    });
    const perPage = Number(q.get('per_page') ?? 30);
    const page = Number(q.get('page') ?? 1);
    const slice = list.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> = {};
    if (page * perPage < list.length) headers.link = `<${fake.url}/repos/${seg[1]}/${seg[2]}/commits?page=${page + 1}>; rel="next"`;
    return json(200, slice.map((c) => ({
      sha: c.h,
      parents: c.p.split(' ').filter(Boolean).map((sha) => ({ sha })),
      commit: { author: { name: c.an, email: c.ae, date: c.date }, committer: { name: c.an, email: c.ae, date: c.date }, message: c.body.replace(/\n+$/, '') },
    })), headers);
  }

  /** GraphQL file ids at commits (GitHubClient.fileIds) of a git-backed repo. */
  function fileIdsQuery(parsed: any): Reply {
    const v = parsed?.variables ?? {};
    const repo = fake.repos.get(`${v.owner}/${v.name}`);
    if (!repo?.git) return { status: 200, body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: `Could not resolve to a Repository with the name '${v.owner}/${v.name}'.` }] } };
    const data: Record<string, unknown> = {};
    for (const m of String(parsed.query).matchAll(/(c\d+):object\(oid:"([0-9a-f]{40})"\)/g)) {
      const run = (...a: string[]): string | null => { try { return execFileSync('git', a, { cwd: repo.git, stdio: 'pipe' }).toString().trim(); } catch { return null; } };
      if (run('cat-file', '-e', `${m[2]}^{commit}`) === null) { data[m[1]] = null; continue; }
      const oid = run('rev-parse', '--verify', '--quiet', `${m[2]}:${v.path}`);
      data[m[1]] = { file: oid ? { oid, size: Number(run('cat-file', '-s', oid)) } : null };
    }
    return { status: 200, headers: { 'x-ratelimit-resource': 'graphql' }, body: { data: { repository: data } } };
  }

  /** GitHub's GraphQL answer: rate-limit headers of the graphql resource, injected errors, or a listing page. */
  function graphql(call: FakeCall): Reply {
    const g = fake.graph;
    const shapes = graphqlShapes();
    const reset = String(Math.floor(g.resetAt / 1000));
    const rateHeaders = (): Record<string, string> => ({
      'x-ratelimit-limit': String(g.limit),
      'x-ratelimit-remaining': String(Math.max(0, g.limit - g.used)),
      'x-ratelimit-used': String(g.used),
      'x-ratelimit-reset': reset,
      'x-ratelimit-resource': 'graphql',
    });
    let parsed: any = {};
    try { parsed = JSON.parse(call.body || '{}'); } catch { /* answered as missing variables */ }
    if (/associatedPullRequests|pullRequest\(number|issueOrPullRequest/.test(String(parsed?.query))) {
      return { status: 200, headers: rateHeaders(), body: pullQuery(String(parsed.query), parsed.variables ?? {}) };
    }
    const org = String(parsed?.variables?.org ?? '');
    const after = (parsed?.variables?.after ?? null) as string | null;
    const fileIds = /file\(path:\$path\)/.test(String(parsed?.query ?? ''));
    if (!fileIds) g.calls.push({ org, after });
    const injected = g.inject.shift();
    if (injected === undefined && fileIds) return fileIdsQuery(parsed);
    if (injected !== undefined) {
      if (typeof injected !== 'string') return injected;
      const shape = shapes[injected];
      const headers: Record<string, string> = { ...shape.headers };
      if ('x-ratelimit-reset' in headers) Object.assign(headers, { 'x-ratelimit-reset': reset, 'x-ratelimit-limit': String(g.limit) });
      return { status: shape.status, headers, body: shape.body };
    }
    const repos = [...g.orgs.entries()].find(([k]) => k.toLowerCase() === org.toLowerCase())?.[1];
    g.used += g.cost;
    const rateLimit = { limit: g.limit, cost: g.cost, remaining: Math.max(0, g.limit - g.used), used: g.used, resetAt: new Date(g.resetAt).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    if (!repos) {
      const body = structuredClone(shapes.orgNotFound.body);
      body.data.rateLimit = rateLimit;
      body.errors[0].message = `Could not resolve to an Organization with the login of '${org}'.`;
      return { status: 200, headers: rateHeaders(), body };
    }
    const sorted = [...repos].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
    const start = indexOf(after);
    const page = Math.floor(start / g.pageSize);
    g.onPage?.(page, org);
    const slice = sorted.slice(start, start + g.pageSize);
    const end = start + slice.length;
    const nodes = slice.map((r) => ({
      name: r.name,
      nameWithOwner: `${org}/${r.name}`,
      isArchived: !!r.archived,
      isEmpty: !!r.empty,
      pushedAt: r.empty ? null : (r.pushedAt ?? new Date(fake.now()).toISOString()),
      defaultBranchRef: r.oid === null ? null : { name: r.branch ?? 'main', target: { oid: r.oid, committedDate: r.committedDate ?? new Date(fake.now()).toISOString() } },
    }));
    return {
      status: 200,
      headers: rateHeaders(),
      body: { data: { rateLimit, organization: { repositories: { pageInfo: { hasNextPage: end < sorted.length, endCursor: slice.length ? cursorOf(end) : null }, nodes } } } },
    };
  }

  const labelNodes = (names: string[] = [], first = 100) => ({ nodes: names.slice(0, first).map((name) => ({ name })) });
  const notFound = (path: string[], message: string) => ({ type: 'NOT_FOUND', path, locations: [], message });

  /** The pull-request GraphQL queries: commit aliases (c0...), one pullRequest(number), and issueOrPullRequest aliases (r0...). */
  function pullQuery(query: string, vars: Record<string, any>): unknown {
    if (/issueOrPullRequest/.test(query)) {
      const data: Record<string, unknown> = {};
      const errors: unknown[] = [];
      for (let i = 0; vars[`o${i}`] !== undefined; i++) {
        const repo = fake.repos.get(`${vars[`o${i}`]}/${vars[`n${i}`]}`);
        const num = Number(vars[`i${i}`]);
        const issue = repo?.issues?.find((x) => x.number === num);
        const pull = repo?.pulls?.find((x) => x.number === num);
        const url = `https://github.com/${vars[`o${i}`]}/${vars[`n${i}`]}`;
        if (!repo) { data[`r${i}`] = null; errors.push(notFound([`r${i}`], 'Could not resolve to a Repository')); continue; }
        if (issue) data[`r${i}`] = { issueOrPullRequest: { __typename: issue.kind === 'pull' ? 'PullRequest' : 'Issue', number: num, title: issue.title, state: issue.state, url: `${url}/${issue.kind === 'pull' ? 'pull' : 'issues'}/${num}`, labels: labelNodes(issue.labels, 10) } };
        else if (pull) data[`r${i}`] = { issueOrPullRequest: { __typename: 'PullRequest', number: num, title: pull.title, state: pull.state, isDraft: !!pull.isDraft, url: `${url}/pull/${num}`, labels: labelNodes(pull.labels, 10) } };
        else { data[`r${i}`] = { issueOrPullRequest: null }; errors.push(notFound([`r${i}`, 'issueOrPullRequest'], `Could not resolve to an issue or pull request with the number of ${num}.`)); }
      }
      return errors.length ? { data, errors } : { data };
    }
    const slug = `${vars.owner}/${vars.name}`;
    const repo = fake.repos.get(slug);
    if (!repo) return { data: { repository: null }, errors: [notFound(['repository'], `Could not resolve to a Repository with the name '${slug}'.`)] };
    const url = (p: FakePull): string => `https://github.com/${slug}/pull/${p.number}`;
    if (/pullRequest\(number/.test(query)) {
      const p = repo.pulls?.find((x) => x.number === vars.number);
      if (!p) return { data: { repository: { pullRequest: null } }, errors: [notFound(['repository', 'pullRequest'], `Could not resolve to a PullRequest with the number of ${vars.number}.`)] };
      const files = p.files ?? [];
      return { data: { repository: { pullRequest: {
        number: p.number, title: p.title, state: p.state, isDraft: !!p.isDraft, url: url(p),
        createdAt: p.createdAt ?? '2026-11-01T09:00:00Z', mergedAt: p.mergedAt ?? null, closedAt: p.closedAt ?? null,
        author: p.author === null ? null : { login: p.author ?? 'ada' }, mergedBy: p.mergedBy ? { login: p.mergedBy } : null,
        baseRefName: p.baseRefName ?? 'main', headRefName: p.headRefName ?? 'feature',
        headRepository: p.headRepository === null ? null : { nameWithOwner: p.headRepository ?? slug },
        mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null, body: p.body ?? null,
        additions: p.additions ?? files.reduce((a, f) => a + f.additions, 0), deletions: p.deletions ?? files.reduce((a, f) => a + f.deletions, 0),
        changedFiles: p.changedFiles ?? files.length, reviewDecision: p.reviewDecision ?? null,
        labels: labelNodes(p.labels, 20),
        latestReviews: { nodes: (p.reviews ?? []).slice(0, 20).map((r) => ({ author: { login: r.author }, state: r.state, submittedAt: r.submittedAt })) },
        comments: { totalCount: p.comments ?? 0 }, reviewThreads: { totalCount: p.reviewThreads ?? 0 }, commits: { totalCount: p.commits ?? 1 },
        files: { totalCount: p.filesTotal ?? files.length, nodes: files.slice(0, 100) },
        ...(query.includes('closingIssuesReferences') ? { closingIssuesReferences: { nodes: (p.closing ?? []).slice(0, 20).map((c) => ({ number: c.number, title: c.title, state: c.state, url: `https://github.com/${c.repo}/issues/${c.number}`, repository: { nameWithOwner: c.repo }, labels: labelNodes(c.labels, 10) })) } } : {}),
      } } } };
    }
    // Commits: c0, c1, ... by the expression in $s0, $s1, ...
    const first = Number(/associatedPullRequests\(first:\s*(\d+)/.exec(query)?.[1] ?? 5);
    const repository: Record<string, unknown> = { defaultBranchRef: { name: repo.defaultBranch ?? 'main' } };
    const errors: unknown[] = [];
    for (let i = 0; vars[`s${i}`] !== undefined; i++) {
      const expr = String(vars[`s${i}`]).toLowerCase();
      const hits = repo.commits.filter((c) => c.sha.startsWith(expr));
      if (hits.length > 1) { repository[`c${i}`] = null; errors.push({ type: 'UNPROCESSABLE', path: ['repository', `c${i}`], message: `The object ${expr} is ambiguous: several commits start with it.` }); continue; }
      const c = hits[0];
      if (!c) { repository[`c${i}`] = null; continue; }
      const numbers = [...(repo.commitPulls?.[c.sha] ?? [])].sort((a, b) => a - b);
      repository[`c${i}`] = {
        oid: c.sha, committedDate: c.date, messageHeadline: c.message.split('\n')[0],
        associatedPullRequests: {
          totalCount: numbers.length,
          nodes: numbers.slice(0, first).map((num) => {
            const p = repo.pulls!.find((x) => x.number === num)!;
            return { number: p.number, title: p.title, state: p.state, isDraft: !!p.isDraft, mergedAt: p.mergedAt ?? null, url: url(p), baseRefName: p.baseRefName ?? 'main', headRefName: p.headRefName ?? 'feature', author: p.author === null ? null : { login: p.author ?? 'ada' }, labels: labelNodes(p.labels, 10) };
          }),
        },
      };
    }
    return errors.length ? { data: { repository }, errors } : { data: { repository } };
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', async () => {
      const call: FakeCall = { method: req.method ?? 'GET', url: req.url ?? '/', headers: { ...req.headers }, body };
      fake.calls.push(call);
      if (fake.delayMs > 0) await new Promise((r) => setTimeout(r, fake.delayMs));
      const reply = fake.intercept?.(call) ?? route(call);
      if (reply.destroy) { req.socket.destroy(); return; }
      const payload = typeof reply.body === 'string' ? reply.body : reply.body === undefined ? '' : JSON.stringify(reply.body);
      res.writeHead(reply.status, {
        'content-type': typeof reply.body === 'string' ? 'text/plain' : 'application/json; charset=utf-8',
        'x-ratelimit-remaining': String(fake.rate.remaining),
        'x-ratelimit-reset': String(fake.rate.reset),
        ...reply.headers,
      });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
