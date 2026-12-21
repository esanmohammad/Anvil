/** Limits and the secret scrubber shared by the GitHub credentials, client and the ref cache. */

/** Mutable only so tests can reach them with small inputs. */
export const GITHUB_LIMITS = {
  /** Wall-clock limit of one tool call, in ms. */
  timeoutMs: 20_000,
  /** How long a page of commits is reused, in ms. */
  commitsCacheTtlMs: 60_000,
  /** Pages kept per process. */
  commitsCacheMax: 200,
  /** Commits author and query filters look through. */
  scanMax: 1_000,
  /** API calls kept for the repo sync: below this the client stops calling. */
  minRemaining: 500,
  /** An installation token with less life left than this is minted again. */
  tokenRefreshBeforeMs: 600_000,
  /** Wait before the one retry after a 5xx or a network error. */
  retry5xxOnceAfterMs: 500,
  /** Commit file lists, file versions and file ids kept per process (immutable: no time limit), by count and by bytes. */
  immutableCacheMax: 5_000,
  immutableCacheBytes: 64 * 1024 * 1024,
};

const SECRETS = [
  /github_pat_[A-Za-z0-9_]+/g,
  /gh[pousr]_[A-Za-z0-9_]+/g,
  /x-access-token:[^@\s]+/g,
  /Bearer \S+/g,
];

/** `text` without any token it may hold (GitHub error bodies, git stderr). */
export function scrub(text: string): string {
  return SECRETS.reduce((t, re) => t.replace(re, '[redacted]'), text);
}
