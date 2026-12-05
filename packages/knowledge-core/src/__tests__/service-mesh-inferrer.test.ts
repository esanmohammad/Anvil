/**
 * Phase B of the service-mesh inference (LLM gap-fill for orphan repos), with a
 * fake OpenAI-compatible gateway: an orphan is a repo no edge reaches —
 * code-signal edges included; orphans go out in small same-domain batches, so
 * each reply fits the output limit; a reply cut off at that limit keeps its
 * complete edges and says so; a batch whose input is unchanged reuses its
 * stored answer instead of calling the LLM again; and if every batch fails,
 * the failure is reported instead of "0 edges".
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inferServiceMesh, resetLlmConfig } from '@esankhan3/anvil-knowledge-core';
import type { RepoProfile } from '@esankhan3/anvil-knowledge-core';

const ENV_KEYS = [
  'ANVIL_LLM_MODE', 'ANVIL_LLM_PROVIDER', 'ANVIL_LLM_MODEL', 'ANVIL_LLM_API_KEY', 'ANVIL_LLM_BASE_URL', 'ANVIL_LLM_HEADERS',
  'CODE_SEARCH_LLM_MODE', 'CODE_SEARCH_LLM_PROVIDER', 'CODE_SEARCH_LLM_MODEL', 'CODE_SEARCH_LLM_API_KEY', 'CODE_SEARCH_LLM_BASE_URL',
];

const profile = (name: string, domain = 'billing', description = ''): RepoProfile => ({
  name, role: 'service', domain, description, technologies: [], exposes: [], consumes: [],
  entryPoints: [], profiledAt: '', profiledBy: '', fingerprintHash: '',
});
const edge = (source: string, target: string, confidence = 0.8) =>
  ({ source, target, type: 'http', evidence: `${source} calls ${target}`, confidence });

/** The orphan names a Phase B prompt lists. */
const orphansIn = (userPrompt: string): string[] =>
  JSON.parse(userPrompt.slice(userPrompt.indexOf('['), userPrompt.indexOf('\n\nHere')));

/** In-memory stand-in for the project's blob store. */
const memoryBlobs = () => {
  const m = new Map<string, unknown>();
  return {
    getJson: async <T>(k: string): Promise<T | null> => (m.has(k) ? (structuredClone(m.get(k)) as T) : null),
    putJson: async (k: string, v: unknown): Promise<void> => { m.set(k, structuredClone(v)); },
  };
};

describe('service mesh Phase B (LLM gap-fill for orphan repos)', () => {
  let server: Server;
  const prompts: string[] = [];
  let answer: (userPrompt: string) => { status?: number; content?: string } = () => ({ content: '[]' });
  const saved: Record<string, string | undefined> = {};

  before(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
        const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
        prompts.push(user);
        const a = answer(user);
        res.writeHead(a.status ?? 200, { 'content-type': 'application/json' });
        res.end(a.status && a.status >= 400
          ? JSON.stringify({ error: 'gateway down' })
          : JSON.stringify({ choices: [{ message: { content: a.content ?? '[]' } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.ANVIL_LLM_MODE = 'api';
    process.env.ANVIL_LLM_PROVIDER = 'openai-compatible';
    process.env.ANVIL_LLM_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.ANVIL_LLM_API_KEY = 'gateway-key';
    process.env.ANVIL_LLM_MODEL = 'anthropic/claude-sonnet-5';
    resetLlmConfig();
  });

  after(async () => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetLlmConfig();
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    prompts.length = 0;
    answer = () => ({ content: '[]' });
  });

  it('a repo that a code-signal edge already links is not an orphan', async () => {
    const log: string[] = [];
    await inferServiceMesh([profile('a'), profile('b'), profile('c')], {
      knownEdges: [{ sourceRepo: 'a', targetRepo: 'b' }],
      onProgress: (m) => log.push(m),
    });
    assert.equal(prompts.length, 1);
    assert.deepEqual(orphansIn(prompts[0]), ['c']);
    assert.ok(log.some((m) => m.startsWith('Phase B: 1 orphan repo(s)')), log.join('\n'));
  });

  it('sends the orphans in batches of at most 25 from one domain', async () => {
    const billing = Array.from({ length: 30 }, (_, i) => profile(`bill-${i}`, 'billing'));
    const auth = Array.from({ length: 10 }, (_, i) => profile(`auth-${i}`, 'auth'));
    await inferServiceMesh([...billing, ...auth]);
    assert.equal(prompts.length, 3);
    const batches = prompts.map(orphansIn);
    for (const b of batches) {
      assert.ok(b.length <= 25, `batch of ${b.length}`);
      assert.equal(new Set(b.map((n) => n.split('-')[0])).size, 1, `one domain per batch: ${b.join(',')}`);
    }
    assert.equal(new Set(batches.flat()).size, 40);
  });

  it('keeps the complete edges of a reply cut off at the output limit, and says so', async () => {
    answer = () => ({ content: `[${JSON.stringify(edge('a', 'b'))},{"source":"b","target":"c","ty` });
    const log: string[] = [];
    const edges = await inferServiceMesh([profile('a'), profile('b'), profile('c')], { onProgress: (m) => log.push(m) });
    assert.deepEqual(edges.map((e) => `${e.sourceRepo}->${e.targetRepo}`), ['a->b']);
    assert.ok(log.some((m) => /cut off/.test(m)), log.join('\n'));
  });

  it('reuses a batch\'s stored answer while its repos are unchanged', async () => {
    answer = () => ({ content: JSON.stringify([edge('a', 'b')]) });
    const blobs = memoryBlobs();
    const repos = [profile('a'), profile('b')];
    const first = await inferServiceMesh(repos, { blobs });
    assert.equal(prompts.length, 1);
    const second = await inferServiceMesh(repos, { blobs });
    assert.equal(prompts.length, 1, 'unchanged: no LLM call');
    assert.deepEqual(second, first);
    await inferServiceMesh([profile('a', 'billing', 'now also sends invoices'), profile('b')], { blobs });
    assert.equal(prompts.length, 2, 'a changed profile asks again');
  });

  it('keeps the batches that worked when one fails, and reports when all fail', async () => {
    answer = (p) => (orphansIn(p)[0].startsWith('bill') ? { status: 500 } : { content: JSON.stringify([edge('auth-0', 'auth-1')]) });
    const log: string[] = [];
    const repos = [profile('bill-0'), profile('bill-1'), profile('auth-0', 'auth'), profile('auth-1', 'auth')];
    const edges = await inferServiceMesh(repos, { onProgress: (m) => log.push(m) });
    assert.deepEqual(edges.map((e) => `${e.sourceRepo}->${e.targetRepo}`), ['auth-0->auth-1']);
    assert.ok(log.some((m) => /1 of 2 batches failed/.test(m)), log.join('\n'));

    answer = () => ({ status: 500 });
    const failed: string[] = [];
    assert.deepEqual(await inferServiceMesh(repos, { onProgress: (m) => failed.push(m) }), []);
    assert.ok(failed.some((m) => /Phase B: LLM inference failed/.test(m)), failed.join('\n'));
  });
});
