/**
 * The commit each repo was last indexed at, from its index_meta.json. A repo
 * mid-cycle (chunks rebuilt, vectors not yet embedded) has no usable commit.
 * Side index on: the commits of the snapshot the retriever reads,
 * so a permalink names the commit its row was built from.
 */

import { getBlobStore } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const cache = new WeakMap<object, Map<string, Promise<string | null>>>();

/**
 * repo -> lastIndexedSha, or null when it is not hex, the repo is mid-cycle
 * (embeddingProvider 'pending') or the read fails. Cached per retriever: a
 * retriever lives until an index run swaps it, so the cache resets with each
 * index generation.
 */
export async function indexedCommits(ctx: ServerContext, retriever: object, repos: Iterable<string>): Promise<Map<string, string | null>> {
  const names = [...new Set(repos)];
  const snapshot = (retriever as { snapshot?: { commits: Record<string, string> } }).snapshot;
  if (snapshot) return new Map(names.map((r) => [r, sha(snapshot.commits[r])]));
  let perRepo = cache.get(retriever);
  if (!perRepo) cache.set(retriever, (perRepo = new Map()));
  const blobs = getBlobStore(ctx.projectName, resolvedKnowledgeConfig());
  for (const repo of names) {
    if (perRepo.has(repo)) continue;
    perRepo.set(repo, blobs.getJson<{ lastIndexedSha?: string; embeddingProvider?: string }>(`${repo}/index_meta.json`).then(
      (meta) => (meta && meta.embeddingProvider !== 'pending' ? sha(meta.lastIndexedSha) : null),
      () => null,
    ));
  }
  return new Map(await Promise.all(names.map(async (r) => [r, await perRepo!.get(r)!] as const)));
}

/** `s` lower-cased when it is a full hex commit id, else null. */
function sha(s: string | undefined): string | null {
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(s ?? '') ? s!.toLowerCase() : null;
}
