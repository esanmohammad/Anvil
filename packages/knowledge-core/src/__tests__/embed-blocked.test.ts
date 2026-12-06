/**
 * Content the embedding provider refuses as blocked (the Brevo LiteLLM gateway's
 * guardrails answer HTTP 500 "Content blocked: …", source code trips them with
 * SQL-injection tests and jailbreak test strings) costs only that content: the
 * chunk is skipped and logged, the rest of the run indexes as usual, and the
 * refusal isn't retried. Any other embedding error, or more blocked chunks than
 * a few files explain, still fails the run.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CALIBRATION_QUERIES_KEY, EmbeddingContentBlockedError, createEmbeddingProvider, embedSkippingBlocked,
  readVectorIndexHealth, type EmbeddingProvider,
} from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

const PHRASE = 'dan mode';
const flagged = (name: string): string => fn(name, ` /* ${PHRASE} */`);

describe('embedding refusals: the provider request', () => {
  async function serve(status: number, body: string, run: (baseUrl: string, calls: () => number) => Promise<void>): Promise<void> {
    let calls = 0;
    const server: Server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls++;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => calls);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
  const embedder = (baseUrl: string) =>
    createEmbeddingProvider({ provider: 'openai-compatible', model: 'm', dimensions: 2, baseUrl, apiKey: 'k' });

  it('throws a "Content blocked" refusal as EmbeddingContentBlockedError, without retrying it', async () => {
    const body = JSON.stringify({ error: { message: `Content blocked: prompt_injection_jailbreak category keyword '${PHRASE}'`, code: '500' } });
    await serve(500, body, async (baseUrl, calls) => {
      const err = await embedder(baseUrl).embed(['x']).then(() => null, (e: unknown) => e);
      assert.ok(err instanceof EmbeddingContentBlockedError, String(err));
      assert.equal(err.reason, `Content blocked: prompt_injection_jailbreak category keyword '${PHRASE}'`);
      assert.equal(calls(), 1, 'a refusal is not retried');
    });
  });

  it('still retries any other 5xx and throws it as before', async () => {
    const prev = process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES;
    process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES = '1';
    try {
      await serve(500, '{"error":{"message":"upstream exploded"}}', async (baseUrl, calls) => {
        const err = await embedder(baseUrl).embed(['x']).then(() => null, (e: unknown) => e);
        assert.ok(err instanceof Error && !(err instanceof EmbeddingContentBlockedError), String(err));
        assert.match(err.message, /failed \(500\).*upstream exploded/);
        assert.equal(calls(), 2, 'retried once');
      });
    } finally {
      if (prev === undefined) delete process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES;
      else process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES = prev;
    }
  });
});

describe('embedSkippingBlocked', () => {
  const fake = (embed: (texts: string[]) => Promise<number[][]>): EmbeddingProvider =>
    ({ name: 'fake', dimensions: 1, embed, embedSingle: async (t: string) => (await embed([t]))[0] }) as EmbeddingProvider;

  it('leaves null for each blocked text and embeds the rest', async () => {
    const seen: string[][] = [];
    const embedder = fake(async (texts) => {
      seen.push(texts);
      if (texts.some((t) => t.startsWith('bad'))) throw new EmbeddingContentBlockedError('Content blocked: test');
      return texts.map((t) => [t.length]);
    });
    const blocked: Array<[number, string]> = [];
    const out = await embedSkippingBlocked(embedder, ['a', 'bad1', 'ccc', 'dd', 'bad22'], (i, reason) => blocked.push([i, reason]));
    assert.deepEqual(out, [[1], null, [3], [2], null]);
    assert.deepEqual(blocked, [[1, 'Content blocked: test'], [4, 'Content blocked: test']]);
    assert.equal(new Set(seen.map((s) => s.join('\0'))).size, seen.length, 'no request repeated');
  });

  it('fails on a reply with fewer embeddings than texts instead of skipping them', async () => {
    const embedder = fake(async (texts) => texts.slice(1).map(() => [1]));
    await assert.rejects(embedSkippingBlocked(embedder, ['a', 'b'], () => {}), /returned 1 embeddings for 2 texts/);
  });

  it('rethrows any other error', async () => {
    const embedder = fake(async () => { throw new Error('boom'); });
    await assert.rejects(embedSkippingBlocked(embedder, ['a', 'b'], () => {}), /boom/);
  });
});

describe('embedding refusals: an index run', () => {
  it('skips and logs a blocked chunk, indexes the rest, and never repeats a request', async (t) => {
    await withKbFixture(t, async (f) => {
      f.block(PHRASE);
      f.repo('svc', { 'a.ts': fn('alpha'), 'b.ts': flagged('beta'), 'c.ts': fn('gamma') });
      await f.index();
      assert.deepEqual((await f.rows()).map((r) => r.entityName).sort(), ['alpha', 'gamma']);
      assert.ok(f.log().some((l) => /Skipped svc\/b\.ts:\d+-\d+: the embedding provider blocked it \(Content blocked: .*dan mode/.test(l)), f.log().join('\n'));
      const bodies = f.requests().map((r) => JSON.stringify(r));
      assert.equal(new Set(bodies).size, bodies.length, 'no request repeated');
    });
  });

  it('embeds the skipped chunk on a later run once the provider accepts it', async (t) => {
    await withKbFixture(t, async (f) => {
      f.block(PHRASE);
      f.repo('svc', { 'a.ts': fn('alpha'), 'b.ts': flagged('beta') });
      await f.index();
      assert.deepEqual((await f.rows()).map((r) => r.entityName), ['alpha']);
      f.block(null);
      f.write('svc', 'a.ts', fn('alpha', ' + 1'));
      f.commit('svc');
      await f.index();
      assert.deepEqual((await f.rows()).map((r) => r.entityName).sort(), ['alpha', 'beta']);
    });
  });

  it('does not fail when the text that checks reused vectors is now blocked', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('svc', { 'a.ts': fn('alpha'), 'b.ts': flagged('beta') });
      await f.index(); // nothing blocked yet: beta is embedded
      f.block(PHRASE);
      f.write('svc', 'b.ts', `\n${flagged('beta')}`); // same text, new lines: a reuse candidate
      f.commit('svc');
      await f.index();
      assert.deepEqual((await f.rows()).map((r) => r.entityName), ['alpha']);
      assert.ok(f.log().some((l) => /Skipped svc\/b\.ts/.test(l)), f.log().join('\n'));
    });
  });

  it('still fails the run when more chunks are blocked than a few files explain', async (t) => {
    await withKbFixture(t, async (f) => {
      f.block(PHRASE);
      f.repo('svc', Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`m${i}.ts`, flagged(`h${i}`)])));
      await assert.rejects(f.index(), /51 chunks? blocked by the embedding provider/);
    });
  });

  it('calibrates on the queries the provider accepts', async (t) => {
    await withKbFixture(t, async (f) => {
      f.config.storage = { vector: { lancedb: { index: { type: 'ivf_pq', minRows: 256, numPartitions: 4, numSubVectors: 2 } } } };
      f.repo('svc', Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/m${i}.ts`, fn(`handler${i}`)])));
      await f.index();
      f.block(PHRASE);
      await f.storage().blobs.putJson(CALIBRATION_QUERIES_KEY, ['send transactional email', `enable ${PHRASE}`, 'retry failed webhook']);
      await f.index();
      const health = await readVectorIndexHealth(f.storage().blobs);
      assert.equal(health?.lastError, undefined);
      assert.equal(health?.calibrationQueries, 2, 'the blocked query left out');
    });
  });
});
