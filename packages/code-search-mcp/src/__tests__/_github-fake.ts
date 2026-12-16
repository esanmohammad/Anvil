/**
 * A GitHub-shaped HTTP server on 127.0.0.1 for the credentials, client and
 * list_commits tests. Status codes and headers follow what the real API
 * answers; the content is synthetic. It verifies App JWTs against a key pair made here, counts calls,
 * and has switches for the failures the client must survive.
 */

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
}

export interface FakeRepo {
  /** Newest first. */
  commits: FakeCommit[];
  /** Branch and tag names to the commit they name. */
  refs: Record<string, string>;
  empty?: boolean;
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
    tokens: [],
    acceptedTokens: new Set(),
    tokenTtlMs: 3_600_000,
    now: Date.now,
    rate: { remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 },
    delayMs: 0,
    graph: { orgs: new Map(), pageSize: 100, cost: 1, limit: 5000, used: 0, resetAt: Date.now() + 3_600_000, inject: [], calls: [] },
    revokeAll() { this.tokens.length = 0; },
    count(prefix) { return this.calls.filter((c) => c.url.startsWith(prefix)).length; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };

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
    if (seg[0] === 'app' && seg[1] === 'installations' && seg[3] === 'access_tokens' && call.method === 'POST') {
      if (!checkJwt(auth)) return json(401, { message: 'A JSON web token could not be decoded' });
      fake.mintBodies.push(JSON.parse(call.body || '{}'));
      const token = `ghs_fake${fake.tokens.length + 1}_${sha(fake.tokens.length).slice(0, 12)}`;
      fake.tokens.push(token);
      return json(201, { token, expires_at: new Date(fake.now() + fake.tokenTtlMs).toISOString() });
    }

    // Everything below needs a valid installation or static token.
    const token = /^Bearer (.+)$/.exec(auth ?? '')?.[1];
    const good = token !== undefined && (fake.acceptedTokens.has(token) || (fake.tokens.length > 0 && token === fake.tokens[fake.tokens.length - 1]));
    if (!good) return json(401, { message: 'Bad credentials' });

    if (seg[0] === 'graphql' && call.method === 'POST') return graphql(call);
    if (seg[0] === 'repos' && seg[3] === 'commits') {
      const repo = fake.repos.get(`${seg[1]}/${seg[2]}`);
      if (!repo) return json(404, { message: 'Not Found' });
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
        commit: {
          author: { name: c.authorName, email: c.authorEmail, date: c.date },
          committer: { name: c.authorName, email: c.authorEmail, date: c.date },
          message: c.message,
        },
      })), headers);
    }
    return json(404, { message: 'Not Found' });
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
    const org = String(parsed?.variables?.org ?? '');
    const after = (parsed?.variables?.after ?? null) as string | null;
    g.calls.push({ org, after });
    const injected = g.inject.shift();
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
