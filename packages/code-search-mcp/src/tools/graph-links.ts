/**
 * GitHub permalinks for the files the graph tools name. A graph node carries
 * no line numbers, so a link points at the file. Like search results, it is at
 * the commit the repo was last indexed at (the graph was built from it), else
 * the clone's HEAD (a repo mid-cycle has no usable indexed commit). Nothing
 * here may fail a tool: on any error the answer simply has no links.
 */

import { getGraphStore, getRetriever, sideIndexOn, type GraphStore } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { permalink, repoIdentity, type RepoIdentity } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { sourcesRoot } from './files.js';
import { indexedCommits } from './indexed-commit.js';

export interface FileRef {
  repo: string;
  file: string;
  /** Link the clone's HEAD, not the indexed commit: the file is newer than the index. */
  head?: boolean;
}

/**
 * With the side index on: repo -> the commit the system graph holds it at
 * (`repo_commits`, written with the graph, so it is never behind the semantic
 * index's commit). Empty with the flag off, and for a repo the graph has no
 * commit for (a graph written before the table existed): callers then use
 * `indexedCommits`, as they always did.
 */
export async function graphCommits(ctx: ServerContext, repos: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!sideIndexOn()) return out;
  const store = await getGraphStore(ctx.projectName, resolvedKnowledgeConfig()).catch(() => null);
  for (const [repo, sha] of store?.repoCommits([...new Set(repos)]) ?? []) {
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha)) out.set(repo, sha.toLowerCase());
  }
  return out;
}

/** The link lines for the items named: '' when none has a link, else '\n' + one URL per line. */
export type LinkLines = (...items: string[]) => string;

const NONE: LinkLines = () => '';

/** A folder name that stays inside the clone root. */
const isFolder = (s: string): boolean => s !== '' && s !== '.' && s !== '..' && !/[\\/\0]/.test(s);

/**
 * Link lines per item: `refs` maps an item (a node key, or a path) to the file
 * it names. An item whose repo is not a GitHub clone under the clone root has none.
 */
export async function linksFor(ctx: ServerContext, refs: Map<string, FileRef>): Promise<LinkLines> {
  try {
    const root = sourcesRoot(ctx);
    if (!root || refs.size === 0) return NONE;
    const repos = [...new Set([...refs.values()].map((r) => r.repo))].filter(isFolder);
    const found = await Promise.all(repos.map(async (r) => [r, await repoIdentity(root, r)] as const));
    const ids = new Map<string, RepoIdentity>(found.flatMap(([r, id]) => (id ? [[r, id] as const] : [])));
    if (ids.size === 0) return NONE;
    // index_meta is readable without the vector store; without a retriever the cache is just not shared.
    const retriever: object = await getRetriever(ctx.projectName, resolvedKnowledgeConfig()).catch(() => ({}));
    const inGraph = await graphCommits(ctx, ids.keys()).catch(() => new Map<string, string>());
    const indexed = await indexedCommits(ctx, retriever, [...ids.keys()].filter((r) => !inGraph.has(r))).catch(() => new Map<string, string | null>());
    const url = (r: FileRef): string | undefined => {
      const id = ids.get(r.repo);
      return id ? permalink(id, r.file, undefined, undefined, r.head ? id.commit : (inGraph.get(r.repo) ?? indexed.get(r.repo) ?? id.commit)) : undefined;
    };
    return (...items) => {
      const urls = new Set<string>();
      for (const item of items) {
        const ref = refs.get(item);
        const u = ref && url(ref);
        if (u) urls.add(u);
      }
      return urls.size === 0 ? '' : `\n${[...urls].join('\n')}`;
    };
  } catch {
    return NONE;
  }
}

/**
 * The file each node key names, for the keys that name one: `repo::file` (a
 * source file) and `repo::file::entity`. Not a file: a workspace package (its
 * path is a folder) and a cross-repo endpoint whose first part is not a file
 * the graph has a module node for (env::NAME, service::name, pkg::name ...).
 */
export function nodeRefs(store: GraphStore, keys: Iterable<string>): Map<string, FileRef> {
  const parts = new Map<string, FileRef>();
  for (const k of keys) {
    const [repo, file] = k.split('::');
    if (repo && file) parts.set(k, { repo, file });
  }
  const types = store.nodeTypes([...parts.keys()]);
  // Types that always come with a real file; the rest need a module node for the file.
  const unsure = [...parts].filter(([k]) => {
    const t = types.get(k);
    return t === undefined || t === '' || t === 'external';
  });
  const modules = unsure.length ? store.nodeTypes(unsure.map(([, r]) => `${r.repo}::${r.file}`)) : new Map<string, string>();
  const out = new Map<string, FileRef>();
  for (const [k, ref] of parts) {
    const t = types.get(k);
    if (t === 'package') continue;
    if (t === undefined || t === '' || t === 'external') {
      if (modules.get(`${ref.repo}::${ref.file}`) !== 'module') continue;
    }
    out.set(k, ref);
  }
  return out;
}

/** Link lines for graph node keys, and for `files` (items that are paths: item -> file). */
export async function nodeLinks(ctx: ServerContext, store: GraphStore | null, keys: Iterable<string>, files?: Map<string, FileRef>): Promise<LinkLines> {
  if (!sourcesRoot(ctx)) return NONE;
  try {
    return await linksFor(ctx, new Map([...(store ? nodeRefs(store, keys) : []), ...(files ?? [])]));
  } catch {
    return NONE;
  }
}
