/**
 * One page of an org's repository listing from GitHub's GraphQL API:
 * each repo's default-branch commit, plus the `rateLimit` the
 * poller budgets with. Errors are coded the way the poller backs off; no
 * message holds a token (the client scrubs).
 */

import { GitHubError, scrub, type GitHubClient } from '../github/client.js';

export const LISTING_QUERY = `query($org: String!, $after: String) {
  rateLimit { limit cost remaining used resetAt }
  organization(login: $org) {
    repositories(first: 100, after: $after, isFork: false, orderBy: {field: NAME, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { name nameWithOwner isArchived isEmpty pushedAt
              defaultBranchRef { name target { ... on Commit { oid committedDate } } } }
    }
  }
}`;

export interface RepoNode {
  name: string;
  nameWithOwner: string;
  isArchived: boolean;
  isEmpty: boolean;
  pushedAt: string | null;
  defaultBranchRef: { name: string; target: { oid?: string; committedDate?: string } | null } | null;
}

export interface RateLimitInfo { limit: number; cost: number; remaining: number; used: number; resetAt: number }

export interface ListingPage {
  nodes: RepoNode[];
  hasNextPage: boolean;
  endCursor: string | null;
  rate: RateLimitInfo | null;
}

export type ListingErrorCode =
  | 'rate_limited' | 'secondary_rate_limited' | 'org_not_found' | 'graphql' | 'budget'
  | 'unauthorized' | 'network' | 'timeout' | 'no_credentials' | 'http';

export class ListingError extends Error {
  /** rate_limited / budget: when the window resets (ms). */
  resetAt?: number;
  /** secondary_rate_limited: retry-after in seconds, if GitHub sent one. */
  retryAfterS?: number;
  status?: number;
  /** Rate limit reported with the error, if any. */
  rate?: RateLimitInfo | null;
  constructor(public code: ListingErrorCode, message: string, extra: Partial<Pick<ListingError, 'resetAt' | 'retryAfterS' | 'status' | 'rate'>> = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

function rateFrom(body: any): RateLimitInfo | null {
  const r = body?.data?.rateLimit;
  if (!r || typeof r.limit !== 'number') return null;
  const resetAt = Date.parse(String(r.resetAt));
  return { limit: r.limit, cost: Number(r.cost) || 0, remaining: Number(r.remaining) || 0, used: Number(r.used) || 0, resetAt: Number.isNaN(resetAt) ? 0 : resetAt };
}

function headerReset(headers: Headers): number | undefined {
  const reset = Number(headers.get('x-ratelimit-reset'));
  return Number.isFinite(reset) && reset > 0 ? reset * 1000 : undefined;
}

/** One page of `org`'s repositories after `after` (null: the first page). */
export async function listingPage(client: Pick<GitHubClient, 'graphql'>, org: string, after: string | null, signal?: AbortSignal): Promise<ListingPage> {
  let a;
  try {
    a = await client.graphql(org, LISTING_QUERY, { org, after }, signal);
  } catch (e) {
    if (e instanceof GitHubError) {
      const code: ListingErrorCode = e.code === 'budget' ? 'budget'
        : e.code === 'unauthorized' ? 'unauthorized'
          : e.code === 'network' ? 'network'
            : e.code === 'timeout' ? 'timeout'
              : e.code === 'no_credentials' ? 'no_credentials' : 'http';
      throw new ListingError(code, e.message, { resetAt: e.resetAt?.getTime() });
    }
    throw e;
  }
  let body: any = null;
  try { body = JSON.parse(a.text); } catch { /* not JSON */ }
  const errors: any[] = Array.isArray(body?.errors) ? body.errors : [];
  const rate = rateFrom(body);
  const message = scrub(String(body?.message ?? errors[0]?.message ?? ''));

  if (errors.some((e) => e?.type === 'RATE_LIMITED')) {
    throw new ListingError('rate_limited', `GitHub GraphQL rate limit used up for ${org}`, { status: a.status, resetAt: headerReset(a.headers) ?? rate?.resetAt, rate });
  }
  if ((a.status === 403 || a.status === 429) && (/secondary rate limit/i.test(message) || a.headers.get('retry-after') !== null || a.status === 429)) {
    const ra = a.headers.get('retry-after');
    throw new ListingError('secondary_rate_limited', `GitHub asked to slow down (${a.status})`, { status: a.status, retryAfterS: ra !== null && Number(ra) > 0 ? Number(ra) : undefined });
  }
  if (a.status === 401) throw new ListingError('unauthorized', 'GitHub rejected the token (401)', { status: 401 });
  if (a.status !== 200) throw new ListingError('http', `GitHub answered HTTP ${a.status}${message ? `: ${message}` : ''}`, { status: a.status });
  if (errors.some((e) => e?.type === 'NOT_FOUND' && Array.isArray(e?.path) && e.path[0] === 'organization')) {
    throw new ListingError('org_not_found', `GitHub has no organization ${org} (or the token cannot see it)`, { status: 200, rate });
  }
  const conn = body?.data?.organization?.repositories;
  if (errors.length > 0 || !conn || !Array.isArray(conn.nodes)) {
    throw new ListingError('graphql', `GitHub GraphQL answered with ${errors.length ? `errors: ${message}` : 'no data'}`, { status: 200, rate });
  }
  return {
    nodes: conn.nodes.filter((n: unknown) => n && typeof (n as RepoNode).name === 'string') as RepoNode[],
    hasNextPage: conn.pageInfo?.hasNextPage === true,
    endCursor: typeof conn.pageInfo?.endCursor === 'string' ? conn.pageInfo.endCursor : null,
    rate,
  };
}
