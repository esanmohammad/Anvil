/**
 * github/credentials.ts against the fake GitHub (_github-fake.ts): App JWT,
 * per-org installation lookup with the default as fallback, token cache and
 * refresh, single flight, and that no secret reaches an error or a log line.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialsFromEnv, GitHubCredentialError } from '../github/credentials.js';
import { startFakeGitHub, type FakeGitHub } from './_github-fake.js';
import { tmp } from './_harness.js';

let fake: FakeGitHub;
let dir = '';
let keyFile = '';
let clock = 0;
let logs: string[] = [];
const now = (): number => clock;

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  GITHUB_API_URL: fake.url,
  GITHUB_APP_ID: '12345',
  GITHUB_APP_INSTALLATION_ID: '999',
  GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
  ...extra,
});
const FULL = { permissions: { contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' } };
const posts = (): number => fake.calls.filter((c) => c.method === 'POST').length;
const make = (e = env()) => credentialsFromEnv(e, { now, log: (l) => logs.push(l) });

before(async () => {
  fake = await startFakeGitHub();
  dir = tmp('cs-ghcred-');
  keyFile = join(dir, 'app.pem');
  writeFileSync(keyFile, fake.privateKeyPem);
});
after(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clock = Date.parse('2026-12-11T10:00:00Z');
  fake.now = now;
  fake.calls.length = 0;
  fake.jwts.length = 0;
  fake.mintBodies.length = 0;
  fake.grants = new Map();
  fake.tokenPermissions = new Map();
  fake.tokens.length = 0;
  fake.installations = new Map([['acme', 111]]);
  fake.intercept = undefined;
  fake.delayMs = 0;
  fake.tokenTtlMs = 3_600_000;
  logs = [];
});

describe('App mode', () => {
  it('signs a JWT the App key verifies, with iss and the iat/exp window', async () => {
    await make().tokenFor('acme');
    assert.ok(fake.jwts.length >= 2);
    for (const j of fake.jwts) {
      assert.equal(j.valid, true);
      assert.deepEqual(j.header, { alg: 'RS256', typ: 'JWT' });
      assert.equal(j.payload.iss, '12345');
      assert.equal(j.payload.iat, Math.floor(clock / 1000) - 60);
      assert.equal(j.payload.exp, Math.floor(clock / 1000) + 540);
    }
  });

  it('looks the org up, reads what the installation grants, mints with contents, metadata, pull_requests and issues read, and the second call makes no request', async () => {
    const creds = make();
    const first = await creds.tokenFor('acme');
    assert.equal(first?.fallback, false);
    assert.match(first!.token, /^ghs_/);
    assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.url}`), ['GET /orgs/acme/installation', 'GET /app/installations/111', 'POST /app/installations/111/access_tokens']);
    assert.deepEqual(fake.mintBodies, [FULL]);
    for (const c of fake.calls) {
      assert.equal(c.headers.accept, 'application/vnd.github+json');
      assert.equal(c.headers['x-github-api-version'], '2022-11-28');
    }
    const second = await creds.tokenFor('acme');
    assert.equal(second?.token, first?.token);
    assert.equal(fake.calls.length, 3);
    assert.deepEqual(logs.length, 1);
    assert.match(logs[0], /^\[github\] minted an installation token for acme \(expires \d\d:\d\d UTC\)$/);
  });

  it('an org with no installation gets the default installation token, flagged fallback', async () => {
    const t = await make().tokenFor('Other');
    assert.equal(t?.fallback, true);
    assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.url}`), ['GET /orgs/Other/installation', 'GET /app/installations/999', 'POST /app/installations/999/access_tokens']);
    assert.match(logs[0], /Other has no installation of the App: using the default installation's token/);
  });

  describe('permissions of the installation', () => {
    const body = (...extra: string[]) => ({ permissions: { contents: 'read', metadata: 'read', ...Object.fromEntries(extra.map((k) => [k, 'read'])) } });
    const noted = (): string[] => logs.filter((l) => l.includes('does not grant'));
    const lookups = (): number => fake.calls.filter((c) => c.method === 'GET' && /^\/app\/installations\/\d+$/.test(c.url)).length;

    it('all granted: asks for all four at read, even where the installation grants write; nothing is logged about permissions', async () => {
      fake.grants.set(111, { contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'read', checks: 'write' });
      await make().tokenFor('acme');
      assert.deepEqual(fake.mintBodies, [FULL]);
      assert.deepEqual(noted(), []);
    });

    it('no issues: asks for contents, metadata and pull_requests, and logs the missing one once', async () => {
      fake.grants.set(111, { contents: 'read', metadata: 'read', pull_requests: 'read' });
      const creds = make();
      await creds.tokenFor('acme');
      assert.deepEqual(fake.mintBodies, [body('pull_requests')]);
      assert.deepEqual(noted(), ['[github] acme: the App installation does not grant issues; get_commit_pull_requests and get_pull_request will be refused or incomplete there']);
      creds.invalidate('acme');
      await creds.tokenFor('acme');
      assert.equal(noted().length, 1);
    });

    it('neither pull_requests nor issues: asks for contents and metadata only, and logs both', async () => {
      fake.grants.set(111, { contents: 'read', metadata: 'read' });
      await make().tokenFor('acme');
      assert.deepEqual(fake.mintBodies, [body()]);
      assert.deepEqual(noted(), ['[github] acme: the App installation does not grant pull_requests, issues; get_commit_pull_requests and get_pull_request will be refused or incomplete there']);
    });

    it('the grants are read at every mint, so a permission added later applies at the next token', async () => {
      fake.grants.set(111, { contents: 'read', metadata: 'read', pull_requests: 'read' });
      fake.installations.set('Twin', 111);
      fake.installations.set('Two', 222);
      const creds = make();
      await creds.tokenFor('acme');
      creds.invalidate('acme');
      await creds.tokenFor('acme');
      await creds.tokenFor('Twin');
      assert.equal(lookups(), 3);
      assert.equal(posts(), 3);
      await creds.tokenFor('Two');
      assert.equal(lookups(), 4);
      assert.deepEqual(fake.mintBodies.slice(0, 3), [body('pull_requests'), body('pull_requests'), body('pull_requests')]);
      assert.deepEqual(fake.mintBodies[3], FULL);
      fake.grants.set(111, { contents: 'read', metadata: 'read', pull_requests: 'write', issues: 'read' });
      creds.invalidate('acme');
      fake.mintBodies.length = 0;
      await creds.tokenFor('acme');
      assert.deepEqual(fake.mintBodies, [FULL]);
    });

    it('a 422 safety net: the installation lost issues between the read and the token request; it is read again and the intersection is requested', async () => {
      const creds = make();
      await creds.tokenFor('acme');
      creds.invalidate('acme');
      fake.mintBodies.length = 0;
      fake.grants.set(111, { contents: 'read', metadata: 'read', pull_requests: 'read' });
      let stale = 1;
      fake.intercept = (c) => (c.method === 'GET' && c.url === '/app/installations/111' && stale-- > 0
        ? { status: 200, body: { id: 111, permissions: { contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' } } } : undefined);
      const t = await creds.tokenFor('acme');
      assert.match(t!.token, /^ghs_/);
      assert.deepEqual(fake.mintBodies, [FULL, body('pull_requests')]);
      assert.equal(lookups(), 3);
      assert.equal(noted().length, 1);
      creds.invalidate('acme');
      fake.mintBodies.length = 0;
      await creds.tokenFor('acme');
      assert.deepEqual(fake.mintBodies, [body('pull_requests')]);
      assert.equal(noted().length, 1, 'the same missing set is not logged again');
    });

    it('a 422 that the re-read does not explain falls back to contents and metadata', async () => {
      let n = 0;
      fake.intercept = (c) => (c.method === 'POST' && c.url.endsWith('/access_tokens') && ++n <= 1 ? { status: 422, body: { message: 'The permissions requested are not granted to this installation.' } } : undefined);
      const t = await make().tokenFor('acme');
      assert.match(t!.token, /^ghs_/);
      assert.deepEqual(fake.mintBodies, [body()]);
      assert.equal(noted().length, 1);
    });

    it('an installation that cannot be read is tried with everything, and the 422 net applies', async () => {
      fake.grants.set(111, { contents: 'read', metadata: 'read', issues: 'read' });
      fake.intercept = (c) => (c.method === 'GET' && /^\/app\/installations\/\d+$/.test(c.url) ? { status: 500, body: { message: 'boom' } } : undefined);
      const t = await make().tokenFor('acme');
      assert.match(t!.token, /^ghs_/);
      assert.deepEqual(fake.mintBodies, [FULL, body()]);
    });

    it('an installation without contents or metadata keeps the failure of the token request', async () => {
      fake.grants.set(111, { metadata: 'read' });
      await assert.rejects(make().tokenFor('acme'), (e: Error) => e instanceof GitHubCredentialError && /access_tokens -> HTTP 422: The permissions requested are not granted to this installation\.$/.test(e.message));
    });

    it('a 422 with another message, and a non-422 failure, are errors without a retry', async () => {
      fake.intercept = (c) => (c.method === 'POST' ? { status: 422, body: { message: 'Validation Failed' } } : undefined);
      await assert.rejects(make().tokenFor('acme'), /HTTP 422: Validation Failed$/);
      assert.equal(posts(), 1);
      fake.calls.length = 0;
      fake.intercept = (c) => (c.method === 'POST' ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined);
      await assert.rejects(make().tokenFor('acme'), /HTTP 403: Resource not accessible by integration$/);
      assert.equal(posts(), 1);
      assert.deepEqual(noted(), []);
    });
  });

  it('a lookup that answers 500 throws, and nothing is minted', async () => {
    fake.intercept = (c) => (c.url.startsWith('/orgs/') ? { status: 500, body: { message: 'boom' } } : undefined);
    await assert.rejects(make().tokenFor('acme'), (e: Error) => e instanceof GitHubCredentialError && /HTTP 500: boom/.test(e.message));
    assert.equal(fake.count('/app/installations'), 0);
  });

  it('a token with 5 minutes left is minted again; one with 20 minutes left is kept', async () => {
    const creds = make();
    fake.tokenTtlMs = 20 * 60_000;
    const a = await creds.tokenFor('acme');
    clock += 5 * 60_000; // 15 minutes left
    assert.equal((await creds.tokenFor('acme'))?.token, a?.token);
    clock += 10 * 60_000; // 5 minutes left
    const b = await creds.tokenFor('acme');
    assert.notEqual(b?.token, a?.token);
    assert.equal(fake.tokens.length, 2);
  });

  it('invalidate drops the cached token of that org only', async () => {
    const creds = make();
    fake.installations.set('Two', 222);
    const a = await creds.tokenFor('acme');
    const other = await creds.tokenFor('Two');
    creds.invalidate('acme');
    const b = await creds.tokenFor('acme');
    assert.notEqual(b?.token, a?.token);
    assert.equal((await creds.tokenFor('Two'))?.token, other?.token);
  });

  it('10 concurrent calls for one org mint once', async () => {
    fake.delayMs = 30;
    const creds = make();
    const all = await Promise.all(Array.from({ length: 10 }, () => creds.tokenFor('acme')));
    assert.equal(new Set(all.map((t) => t?.token)).size, 1);
    assert.equal(posts(), 1);
    assert.equal(fake.count('/app/installations/111'), 2, 'one read of the installation, one token request');
    assert.equal(fake.count('/orgs/'), 1);
  });

  it('a caller that aborts stops waiting, and the shared mint still serves the others', async () => {
    fake.delayMs = 50;
    const creds = make();
    const ac = new AbortController();
    const aborted = creds.tokenFor('acme', { signal: ac.signal });
    const other = creds.tokenFor('acme');
    ac.abort(new Error('gone'));
    await assert.rejects(aborted, /gone/);
    assert.match((await other)!.token, /^ghs_/);
    assert.equal(posts(), 1);
  });

  it('an unreadable key file names the path; neither key nor token content is in the error or the logs', async () => {
    const missing = join(dir, 'nope.pem');
    const creds = make(env({ GITHUB_APP_PRIVATE_KEY_FILE: missing }));
    await assert.rejects(creds.tokenFor('acme'), (e: Error) => {
      assert.ok(e instanceof GitHubCredentialError);
      assert.ok(e.message.includes(missing));
      return true;
    });
    // A key that is not a key: the error does not echo it.
    const junk = join(dir, 'junk.pem');
    writeFileSync(junk, '-----BEGIN PRIVATE KEY-----\nTOPSECRETKEYMATERIAL\n-----END PRIVATE KEY-----\n');
    await assert.rejects(make(env({ GITHUB_APP_PRIVATE_KEY_FILE: junk })).tokenFor('acme'), (e: Error) => {
      assert.ok(!e.message.includes('TOPSECRETKEYMATERIAL'));
      assert.ok(e.message.includes(junk));
      return true;
    });
    // A good run: the logs hold no token, JWT or key.
    const t = await make().tokenFor('acme');
    const all = logs.join('\n');
    assert.ok(!all.includes(t!.token));
    assert.ok(!all.includes('BEGIN'));
    assert.ok(!/eyJ/.test(all));
  });

  it('a token planted in a GitHub error body is scrubbed from the error', async () => {
    fake.intercept = (c) => (c.url.startsWith('/orgs/') ? { status: 500, body: { message: 'bad ghp_abcDEF123456 and Bearer sekrit' } } : undefined);
    await assert.rejects(make().tokenFor('acme'), (e: Error) => !/ghp_abc|sekrit/.test(e.message));
  });

  it('incomplete App settings give the stated error on every call', async () => {
    for (const extra of [{ GITHUB_APP_INSTALLATION_ID: '' }, { GITHUB_APP_PRIVATE_KEY_FILE: '' }]) {
      const creds = make(env(extra));
      for (let i = 0; i < 2; i++) {
        await assert.rejects(creds.tokenFor('acme'), (e: Error) => e instanceof GitHubCredentialError
          && /^GitHub App settings incomplete: GITHUB_APP_ID needs GITHUB_APP_INSTALLATION_ID and a readable GITHUB_APP_PRIVATE_KEY_FILE \(.*\)$/.test(e.message));
      }
    }
    assert.equal(fake.calls.length, 0);
  });
});

describe('token and none modes', () => {
  it('GITHUB_TOKEN is returned as is, without a request', async () => {
    const creds = credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' });
    assert.equal(creds.mode, 'token');
    assert.deepEqual(await creds.tokenFor('any'), { token: 'ghp_static', fallback: false });
    creds.invalidate('any');
    assert.equal((await creds.tokenFor('any'))?.token, 'ghp_static');
    assert.equal(fake.calls.length, 0);
  });

  it('GITHUB_TOKEN_FILE: the file is read at each use (trimmed), nothing is logged, and no request is made', async () => {
    const f = join(dir, 'token');
    writeFileSync(f, 'ghp_from_file\n', { mode: 0o600 });
    const creds = make({ GITHUB_TOKEN_FILE: f });
    assert.equal(creds.mode, 'token');
    assert.deepEqual(await creds.tokenFor('any'), { token: 'ghp_from_file', fallback: false });
    writeFileSync(f, 'ghp_rotated\n');
    assert.equal((await creds.tokenFor('any'))?.token, 'ghp_rotated', 'read at use, not at start');
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(logs, []);
  });

  it('GITHUB_TOKEN keeps working and wins over GITHUB_TOKEN_FILE', async () => {
    const f = join(dir, 'token2');
    writeFileSync(f, 'ghp_from_file');
    const creds = make({ GITHUB_TOKEN: 'ghp_env', GITHUB_TOKEN_FILE: f });
    assert.equal((await creds.tokenFor('any'))?.token, 'ghp_env');
  });

  it('GITHUB_TOKEN_FILE: a missing or empty file is a GitHubCredentialError that names the path and holds no token', async () => {
    const missing = join(dir, 'nope');
    await assert.rejects(make({ GITHUB_TOKEN_FILE: missing }).tokenFor('any'), (e: Error) => e instanceof GitHubCredentialError && e.message.includes(missing));
    const empty = join(dir, 'empty');
    writeFileSync(empty, ' \n');
    await assert.rejects(make({ GITHUB_TOKEN_FILE: empty }).tokenFor('any'), (e: Error) => e instanceof GitHubCredentialError && e.message.includes(empty));
  });

  it('the App wins over GITHUB_TOKEN_FILE too', () => {
    assert.equal(make(env({ GITHUB_TOKEN_FILE: join(dir, 'token') })).mode, 'app');
  });

  it('with neither, tokenFor is null', async () => {
    const creds = credentialsFromEnv({});
    assert.equal(creds.mode, 'none');
    assert.equal(await creds.tokenFor('any'), null);
  });

  it('the App wins over GITHUB_TOKEN when both are set', () => {
    assert.equal(make(env({ GITHUB_TOKEN: 'ghp_static' })).mode, 'app');
  });
});
