/**
 * The two GitHub REST calls the tools need: resolve a ref to a commit SHA, and
 * list a page of commits. Errors are coded so a tool can answer in words; no
 * message holds a token (scrub). Calls stop short of GITHUB_LIMITS.minRemaining
 * so the repo sync keeps its share of the hourly budget.
 */

import { GitHubCredentialError, type GitHubCredentials } from './credentials.js';
import { GITHUB_LIMITS, scrub } from './common.js';

export { GITHUB_LIMITS, scrub };

export type GitHubErrorCode =
  | 'not_found' | 'unknown_ref' | 'empty_repo' | 'rate_limited' | 'secondary_rate_limited' | 'budget'
  | 'unauthorized' | 'forbidden' | 'network' | 'timeout' | 'no_credentials' | 'http';

export class GitHubError extends Error {
  status?: number;
  resetAt?: Date;
  retryAfterS?: number;
  /** budget: calls left when the client stopped. */
  remaining?: number;
  /** The org has no installation of the App: the default installation's token was used. */
  fallback?: boolean;
  constructor(public code: GitHubErrorCode, message: string, public org: string, public repo: string, extra: Partial<Pick<GitHubError, 'status' | 'resetAt' | 'retryAfterS' | 'remaining' | 'fallback'>> = {}) {
    super(scrub(message));
    Object.assign(this, extra);
  }
}

export interface CommitRow { sha: string; date: string /* commit.committer.date */; authorName: string; authorEmail: string; message: string }

export interface CommitsQuery { sha?: string; path?: string; since?: string; until?: string; perPage: number; page: number }

/**
 * Names git refuses or that could be taken for an option or a revision
 * expression: false means "not a valid branch, tag or commit name".
 */
export function validRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 255) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock')) return false;
  return !(ref.includes('..') || ref.includes('@{') || ref.includes('//'));
}

const enc = (s: string): string => s.split('/').map(encodeURIComponent).join('/');
const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = (): void => { clearTimeout(t); reject(signal.reason); };
  signal.addEventListener('abort', onAbort, { once: true });
});

export interface Answer { status: number; headers: Headers; text: string; fallback: boolean }

/** GitHub's rate-limit buckets the client keeps apart: REST calls count against `core`, GraphQL against `graphql`. */
export type RateResource = 'core' | 'graphql';

export class GitHubClient {
  private readonly api: string;
  private readonly now: () => number;
  /** Remembered x-ratelimit-remaining, by org and x-ratelimit-resource. */
  private readonly budget = new Map<string, { remaining: number; resetAt: number }>();
  private readonly pages = new Map<string, { at: number; value: { rows: CommitRow[]; hasNext: boolean } }>();

  constructor(private readonly creds: GitHubCredentials, opts: { apiUrl?: string; now?: () => number } = {}) {
    this.api = (opts.apiUrl ?? process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
    this.now = opts.now ?? Date.now;
  }

  /** The 40-hex lower-case commit a branch, tag or (short) SHA names. */
  async resolveRef(org: string, repo: string, ref: string, signal?: AbortSignal): Promise<string> {
    const name = ref.replace(/^refs\/(heads|tags)\//, '$1/');
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits/${enc(name)}`, 'application/vnd.github.sha', signal);
    if (a.status === 200) {
      const sha = a.text.trim().toLowerCase();
      if (/^[0-9a-f]{40}$/.test(sha)) return sha;
      throw new GitHubError('http', 'GitHub answered with something that is not a commit SHA', org, repo, { status: 200 });
    }
    if (a.status === 422) throw new GitHubError('unknown_ref', `${org}/${repo} has no ref ${ref}`, org, repo, { status: 422 });
    throw this.failed(a, org, repo);
  }

  async listCommitsPage(org: string, repo: string, q: CommitsQuery, signal?: AbortSignal): Promise<{ rows: CommitRow[]; hasNext: boolean }> {
    const qs = [
      q.sha !== undefined && `sha=${encodeURIComponent(q.sha)}`,
      q.path !== undefined && `path=${encodeURIComponent(q.path)}`,
      q.since !== undefined && `since=${encodeURIComponent(q.since)}`,
      q.until !== undefined && `until=${encodeURIComponent(q.until)}`,
      `per_page=${q.perPage}`,
      `page=${q.page}`,
    ].filter(Boolean).join('&');
    const key = `${org.toLowerCase()}/${repo.toLowerCase()}?${qs}`;
    const hit = this.pages.get(key);
    if (hit && this.now() - hit.at < GITHUB_LIMITS.commitsCacheTtlMs) {
      this.pages.delete(key);
      this.pages.set(key, hit);
      return hit.value;
    }
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits?${qs}`, 'application/vnd.github+json', signal);
    if (a.status !== 200) throw this.failed(a, org, repo);
    let items: any[];
    try { items = JSON.parse(a.text); } catch { items = []; }
    const rows: CommitRow[] = (Array.isArray(items) ? items : []).map((c) => ({
      sha: String(c.sha),
      date: String(c.commit?.committer?.date ?? c.commit?.author?.date ?? ''),
      authorName: String(c.commit?.author?.name ?? ''),
      authorEmail: String(c.commit?.author?.email ?? ''),
      message: String(c.commit?.message ?? ''),
    }));
    const value = { rows, hasNext: /<[^>]*>;\s*rel="next"/.test(a.headers.get('link') ?? '') };
    this.pages.delete(key);
    this.pages.set(key, { at: this.now(), value });
    while (this.pages.size > GITHUB_LIMITS.commitsCacheMax) this.pages.delete(this.pages.keys().next().value!);
    return value;
  }

  /**
   * POST /graphql for an org, with that org's token: 401 re-mints and retries
   * once, a 5xx or network error is retried once. The answer is returned as it
   * came (the caller reads GraphQL errors); counts against the graphql bucket.
   */
  async graphql(org: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<Answer> {
    return this.request(org, '', '/graphql', 'application/json', signal, { method: 'POST', body: JSON.stringify({ query, variables }), resource: 'graphql' });
  }

  /** The error of a response that is not the one the caller was waiting for. */
  private failed(a: Answer, org: string, repo: string): GitHubError {
    const { status } = a;
    if (status === 404) return new GitHubError('not_found', `GitHub returned 404 for ${org}/${repo}`, org, repo, { status, fallback: a.fallback });
    if (status === 409) return new GitHubError('empty_repo', `${org}/${repo} is empty`, org, repo, { status });
    if (status === 401) return new GitHubError('unauthorized', 'GitHub rejected the token (401)', org, repo, { status });
    if (status === 403 || status === 429) {
      const reset = Number(a.headers.get('x-ratelimit-reset'));
      if (a.headers.get('x-ratelimit-remaining') === '0') {
        return new GitHubError('rate_limited', `GitHub API rate limit used up for ${org}`, org, repo, { status, resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined });
      }
      const retryAfter = a.headers.get('retry-after');
      if (retryAfter !== null || status === 429) {
        return new GitHubError('secondary_rate_limited', `GitHub asked to slow down (${status})`, org, repo, { status, retryAfterS: Number(retryAfter) || 60 });
      }
      return new GitHubError('forbidden', `GitHub refused ${org}/${repo} (403)`, org, repo, { status });
    }
    let message = '';
    try { message = String(JSON.parse(a.text)?.message ?? ''); } catch { /* not JSON */ }
    return new GitHubError('http', `GitHub answered HTTP ${status}${message ? `: ${message}` : ''}`, org, repo, { status });
  }

  private async request(org: string, repo: string, path: string, accept: string, signal?: AbortSignal,
    post?: { method: 'POST'; body: string; resource: RateResource }): Promise<Answer> {
    const resource: RateResource = post?.resource ?? 'core';
    const keyOf = (r: string): string => `${org.toLowerCase()}\u0000${r}`;
    const left = this.budget.get(keyOf(resource));
    if (left && left.remaining < GITHUB_LIMITS.minRemaining && this.now() < left.resetAt) {
      throw new GitHubError('budget', `GitHub API budget for ${org} is low (${left.remaining} calls left)`, org, repo, { remaining: left.remaining, resetAt: new Date(left.resetAt) });
    }
    const all = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(GITHUB_LIMITS.timeoutMs)]);
    let retried401 = false;
    let retriedOnce = false;
    for (;;) {
      let cred: Awaited<ReturnType<GitHubCredentials['tokenFor']>>;
      try {
        cred = await this.creds.tokenFor(org, { signal: all });
      } catch (err) {
        if (err instanceof GitHubCredentialError) throw new GitHubError('unauthorized', err.message, org, repo);
        throw this.aborted(err, all, org, repo);
      }
      if (!cred) throw new GitHubError('no_credentials', 'no GitHub credentials', org, repo);
      let a: Answer | null = null;
      try {
        const res = await fetch(`${this.api}${path}`, {
          ...(post ? { method: post.method, body: post.body } : {}),
          headers: {
            Authorization: `Bearer ${cred.token}`,
            Accept: accept,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'code-search-mcp',
            ...(post ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: all,
        });
        a = { status: res.status, headers: res.headers, text: await res.text(), fallback: cred.fallback };
      } catch (err) {
        if (all.aborted) throw this.aborted(err, all, org, repo);
        if (retriedOnce) throw new GitHubError('network', `could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`, org, repo);
      }
      if (a) {
        const remaining = a.headers.get('x-ratelimit-remaining');
        const reset = Number(a.headers.get('x-ratelimit-reset'));
        if (remaining !== null && Number.isFinite(reset) && reset > 0) {
          this.budget.set(keyOf(a.headers.get('x-ratelimit-resource') ?? resource), { remaining: Number(remaining), resetAt: reset * 1000 });
        }
        if (a.status === 401 && !retried401) {
          retried401 = true;
          this.creds.invalidate(org);
          continue;
        }
        if (a.status < 500 || retriedOnce) return a;
      }
      retriedOnce = true;
      try { await sleep(GITHUB_LIMITS.retry5xxOnceAfterMs, all); } catch (err) { throw this.aborted(err, all, org, repo); }
    }
  }

  private aborted(err: unknown, all: AbortSignal, org: string, repo: string): unknown {
    if (all.aborted && (all.reason as Error | undefined)?.name === 'TimeoutError') {
      return new GitHubError('timeout', `GitHub did not answer within ${GITHUB_LIMITS.timeoutMs / 1000} s`, org, repo);
    }
    return all.aborted ? all.reason : err;
  }
}
