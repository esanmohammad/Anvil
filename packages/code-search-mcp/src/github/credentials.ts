/**
 * The GitHub token this server calls the API and git with: an installation
 * token of the GitHub App (per org, minted and cached), a static GITHUB_TOKEN
 * (or a file holding one, GITHUB_TOKEN_FILE, read at each use so the token is
 * not in the process environment), or none. A TypeScript port of mint-github-token.mjs in the image. Nothing
 * here logs or returns a key, a JWT or a token except tokenFor's result.
 */

import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { GITHUB_LIMITS, scrub } from './common.js';

export type CredentialMode = 'app' | 'token' | 'none';

/** The message never contains a token or key. */
export class GitHubCredentialError extends Error {}

export interface GitHubCredentials {
  readonly mode: CredentialMode;
  /** Token for this org; null in mode none. fallback: the org has no installation of the App, the default installation's token was given. */
  tokenFor(org: string, opts?: { signal?: AbortSignal }): Promise<{ token: string; fallback: boolean } | null>;
  /** Drop the cached token of this org (after a 401). */
  invalidate(org: string): void;
}

export interface CredentialOptions {
  now?: () => number;
  log?: (line: string) => void;
}

/** Read-only permissions asked for besides contents and metadata, when the installation grants them (at read or write level). */
const OPTIONAL_PERMISSIONS = ['pull_requests', 'issues'] as const;

interface Minted { token: string; expiresAt: number; fallback: boolean }

const b64url = (s: string): string => Buffer.from(s).toString('base64url');
const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

/** `promise`, or a rejection as soon as `signal` aborts (the work itself goes on for the callers sharing it). */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function credentialsFromEnv(env: NodeJS.ProcessEnv = process.env, opts: CredentialOptions = {}): GitHubCredentials {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.error(line));

  const appId = env.GITHUB_APP_ID;
  if (!appId) {
    const token = env.GITHUB_TOKEN;
    if (token) return { mode: 'token', tokenFor: async () => ({ token, fallback: false }), invalidate: () => {} };
    const tokenFile = env.GITHUB_TOKEN_FILE;
    if (tokenFile) {
      return {
        mode: 'token',
        async tokenFor() {
          let text: string;
          try { text = (await readFile(tokenFile, 'utf-8')).trim(); } catch { text = ''; }
          if (!text) throw new GitHubCredentialError(`GITHUB_TOKEN_FILE (${tokenFile}) is not readable or is empty`);
          return { token: text, fallback: false };
        },
        invalidate: () => {},
      };
    }
    return { mode: 'none', tokenFor: async () => null, invalidate: () => {} };
  }

  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const defaultInstallation = env.GITHUB_APP_INSTALLATION_ID;
  const keyFile = env.GITHUB_APP_PRIVATE_KEY_FILE;
  const incomplete = (): GitHubCredentialError => new GitHubCredentialError(
    `GitHub App settings incomplete: GITHUB_APP_ID needs GITHUB_APP_INSTALLATION_ID and a readable GITHUB_APP_PRIVATE_KEY_FILE (${keyFile ?? 'not set'})`);
  const cache = new Map<string, Minted>();
  const inflight = new Map<string, Promise<Minted>>();
  /** The optional permissions each installation granted at its last mint (used when the next read fails). */
  const granted = new Map<string, string[]>();
  const missingNoted = new Set<string>();

  async function appJwt(): Promise<string> {
    if (!defaultInstallation || !keyFile) throw incomplete();
    let key: string;
    try { key = await readFile(keyFile, 'utf-8'); } catch { throw incomplete(); }
    const iat = Math.floor(now() / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: iat - 60, exp: iat + 540, iss: appId }))}`;
    try {
      return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
    } catch {
      throw new GitHubCredentialError(`GitHub App private key (${keyFile}) could not sign a token: is it an RSA key in PEM form?`);
    }
  }

  async function call(path: string, init: RequestInit): Promise<{ res: Response; body: any }> {
    let res: Response;
    try {
      res = await fetch(`${api}${path}`, { ...init, signal: AbortSignal.timeout(GITHUB_LIMITS.timeoutMs) });
    } catch (err) {
      throw new GitHubCredentialError(`GitHub did not answer ${init.method ?? 'GET'} ${path}: ${scrub(err instanceof Error ? err.message : String(err))}`);
    }
    return { res, body: await res.json().catch(() => ({})) };
  }

  async function mint(org: string): Promise<Minted> {
    const headers = {
      Authorization: `Bearer ${await appJwt()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    let installation = defaultInstallation!;
    let fallback = false;
    const lookup = await call(`/orgs/${encodeURIComponent(org)}/installation`, { headers });
    if (lookup.res.ok && lookup.body?.id) installation = String(lookup.body.id);
    else if (lookup.res.status === 404) fallback = true;
    else {
      throw new GitHubCredentialError(`GET /orgs/${org}/installation -> HTTP ${lookup.res.status}: ${scrub(String(lookup.body?.message ?? 'no installation id in the response'))}`);
    }
    /** The optional permissions the installation grants; undefined when it cannot be read. */
    const readGrants = async (): Promise<string[] | undefined> => {
      const r = await call(`/app/installations/${installation}`, { headers });
      const p = r.body?.permissions;
      if (!r.res.ok || !p || typeof p !== 'object') return undefined;
      return OPTIONAL_PERMISSIONS.filter((k) => p[k] === 'read' || p[k] === 'write');
    };
    const request = (optional: string[]) => call(`/app/installations/${installation}/access_tokens`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ permissions: { contents: 'read', metadata: 'read', ...Object.fromEntries(optional.map((k) => [k, 'read'])) } }),
    });
    const notGranted = (r: { res: Response; body: any }): boolean => r.res.status === 422 && /not granted/i.test(String(r.body?.message ?? ''));
    // Read at every mint (about hourly per org), so a permission added or removed on GitHub applies at the next token.
    let used = await readGrants() ?? granted.get(installation) ?? [...OPTIONAL_PERMISSIONS];
    let created = await request(used);
    if (notGranted(created) && used.length > 0) {
      // The installation changed or could not be read: read it again once, then fall back to contents and metadata.
      const fresh = await readGrants();
      if (fresh && fresh.join() !== used.join()) { used = fresh; created = await request(used); }
      if (notGranted(created) && used.length > 0) { used = []; created = await request(used); }
    }
    if (created.res.status !== 201 || typeof created.body?.token !== 'string') {
      throw new GitHubCredentialError(`POST /app/installations/${installation}/access_tokens -> HTTP ${created.res.status}: ${scrub(String(created.body?.message ?? 'no token in the response'))}`);
    }
    const parsed = Date.parse(created.body.expires_at);
    const expiresAt = Number.isNaN(parsed) ? now() + 55 * 60_000 : parsed;
    log(fallback
      ? `[github] ${org} has no installation of the App: using the default installation's token (expires ${hhmm(expiresAt)} UTC)`
      : `[github] minted an installation token for ${org} (expires ${hhmm(expiresAt)} UTC)`);
    granted.set(installation, used);
    const missing = OPTIONAL_PERMISSIONS.filter((k) => !used.includes(k));
    const note = `${installation}:${missing.join()}`;
    if (missing.length > 0 && !missingNoted.has(note)) {
      missingNoted.add(note);
      log(`[github] ${org}: the App installation does not grant ${missing.join(', ')}; get_commit_pull_requests and get_pull_request will be refused or incomplete there`);
    }
    return { token: created.body.token, expiresAt, fallback };
  }

  return {
    mode: 'app',
    async tokenFor(org, o) {
      const key = org.toLowerCase();
      const hit = cache.get(key);
      if (hit && hit.expiresAt - now() > GITHUB_LIMITS.tokenRefreshBeforeMs) return { token: hit.token, fallback: hit.fallback };
      let pending = inflight.get(key);
      if (!pending) {
        pending = mint(org).then((m) => { cache.set(key, m); return m; }).finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      const m = await abortable(pending, o?.signal);
      return { token: m.token, fallback: m.fallback };
    },
    invalidate(org) {
      cache.delete(org.toLowerCase());
    },
  };
}
