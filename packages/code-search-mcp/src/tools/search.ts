/**
 * Search tools — hybrid, semantic, and keyword search.
 */

import type { ServerContext } from '../server.js';
import { getRetriever, findChunksInProject } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { metrics } from '../observability/metrics.js';
import { permalink, repoIdentity, type RepoIdentity } from '../repo-identity.js';
import { fileToolsEnabled, sourcesRoot } from './files.js';
import { indexedCommits } from './indexed-commit.js';
import { buildSearchFilter, nameList, repoList, searchFilterProps } from './search-filters.js';
import { staleFor } from './index-tools.js';
import { quarantinedOrNull } from './quarantine.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const queryProps = {
  query: { type: 'string', minLength: 1, description: 'Search query (natural language or code identifier)' },
  maxResults: { type: 'integer', minimum: 1, description: 'Max results to return (default: 10)' },
  // Agents send repos as an array, one name, or a comma-joined string — all accepted.
  repos: {
    anyOf: [
      { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      { type: 'string', minLength: 1 },
    ],
    description: 'Only search these repos (optional): an array of names, one name, or a comma-separated list',
  },
};

/** The listed `inputSchema` of the 3 search tools: the filters are listed only with CODE_SEARCH_FILE_TOOLS on. */
const searchSchema = (withFilters: boolean) => ({
  type: 'object' as const,
  properties: withFilters ? { ...queryProps, ...searchFilterProps } : queryProps,
  required: ['query'],
});

export function registerSearchTools() {
  const inputSchema = searchSchema(fileToolsEnabled());
  return [
    {
      name: 'search_code',
      description: 'Hybrid search across all repos using vector + BM25 + graph expansion + reranking. Best for general queries. Needs the embedder.',
      inputSchema,
    },
    {
      name: 'search_semantic',
      description: 'Vector-only semantic search. Best for conceptual questions like "how does X work?". Needs the embedder.',
      inputSchema,
    },
    {
      name: 'search_exact',
      description: 'BM25 keyword search, led by exact symbol-name and exact-phrase hits. Best for exact function names, error codes, file paths. Works without the embedder.',
      inputSchema,
    },
    {
      name: 'get_code_snippet',
      description: 'Fetch the source code for one entity by qualified name. Pass either id="repo::path/to/file::entity" or the separate repo/file/entity fields. Returns just that symbol — far cheaper than reading the whole file.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          id: { type: 'string', minLength: 1, description: 'Qualified id "repo::filePath::entity" (or "repo::filePath" for a whole file)' },
          repo: { type: 'string', minLength: 1, description: 'Repository name (alternative to id)' },
          file: { type: 'string', minLength: 1, description: 'File path relative to repo root (alternative to id)' },
          entity: { type: 'string', minLength: 1, description: 'Entity name (optional; with repo/file)' },
        },
      },
    },
  ];
}

// Validation always uses the full schema: with the flag off the filters are
// honoured when sent, just not listed.
const FULL_SCHEMAS = new Map(registerSearchTools().map((t) => [t.name, (t.name === 'get_code_snippet' ? t.inputSchema : searchSchema(true)) as InputSchema]));

/** The permalink of each chunk (null: no GitHub clone), at the commit its repo was indexed at, else the clone's HEAD. */
async function linkLines(ctx: ServerContext, retriever: object | null, chunks: Array<{ repoName: string; filePath: string; startLine?: number; endLine?: number }>): Promise<(string | null)[]> {
  const root = sourcesRoot(ctx);
  if (!root) return chunks.map(() => null);
  const repos = [...new Set(chunks.map((c) => c.repoName))];
  const ids = new Map<string, RepoIdentity | null>(await Promise.all(repos.map(async (r) => [r, await repoIdentity(root, r)] as const)));
  const indexed = retriever ? await indexedCommits(ctx, retriever, repos.filter((r) => ids.get(r))) : new Map<string, string | null>();
  return chunks.map((c) => {
    const id = ids.get(c.repoName);
    return id ? permalink(id, c.filePath, c.startLine, c.endLine, indexed.get(c.repoName) ?? id.commit) : null;
  });
}
/** Metric `mode` label per tool — the same values InProcessBackend records. */
const METRIC_MODE: Record<string, string> = { search_code: 'hybrid', search_semantic: 'vector', search_exact: 'bm25' };

export async function handleSearchTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  const schema = FULL_SCHEMAS.get(name);
  if (!schema) return null;
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  // get_code_snippet reads the vector store, else the repo's chunk file —
  // embedder-independent, so it doesn't gate on ctx.indexReady.
  if (name === 'get_code_snippet') return await handleGetCodeSnippet(args, ctx);

  // BM25 needs no embeddings, so search_exact serves whatever the index already
  // holds; the vector modes wait for the index to finish.
  if (!ctx.indexReady && name !== 'search_exact') {
    return toolText('Index not ready — indexing is still running or has not completed. Check index_status for progress.');
  }

  const query = args.query as string;
  const maxResults = (args.maxResults as number | undefined) ?? 10;
  const repos = args.repos === undefined || args.repos === null ? undefined : repoList(args.repos);
  if (repos?.length === 0) return toolError(`${name}: "repos" must name at least one repo.`);
  const languages = args.languages === undefined || args.languages === null ? undefined : nameList(args.languages);
  if (languages?.length === 0) return toolError(`${name}: "languages" must name at least one language.`);
  const paths = args.paths === undefined || args.paths === null ? undefined : Array.isArray(args.paths) ? (args.paths as string[]) : [args.paths as string];
  const filter = languages || paths ? buildSearchFilter(languages, paths, query) : { notes: [], label: '' };
  if ('error' in filter) return toolError(`${name}: ${filter.error}`);
  if ('empty' in filter) return toolText(filter.empty);
  const modeMap: Record<string, string> = {
    search_code: 'vector+bm25+graph',
    search_semantic: 'vector',
    search_exact: 'bm25',
  };

  const started = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  try {
    const retriever = await getRetriever(ctx.projectName, resolvedKnowledgeConfig());
    const result = await retriever.retrieve(query, {
      maxChunks: maxResults,
      // A search tool returns a fixed COUNT of results; the config token budget
      // is for LLM-context packing and would truncate below maxResults (the
      // benchmark saw ~6.6 of 10 returned). Give maxChunks room to bind while
      // still bounding a pathological all-huge-chunks payload.
      maxTokens: maxResults * 4000,
      repoFilter: repos,
      ...(filter.where ? { filter: filter.where } : {}),
      mode: modeMap[name] as any,
    });
    const notes = [...filter.notes, ...await staleNotes(ctx, result.chunks.map((sc) => sc.chunk.repoName))];
    const noteLines = notes.map((note) => `\n${note}`).join('');

    if (result.chunks.length === 0) {
      return toolText(`No results found for "${query}"${filter.label ? ` (filters: ${filter.label})` : ''}${ctx.indexReady ? '' : ' (indexing has not completed — check index_status)'}${noteLines}`);
    }

    const links = await linkLines(ctx, retriever, result.chunks.map((sc) => sc.chunk));
    const text = result.chunks.map((sc, i) => {
      const c = sc.chunk;
      return `### ${i + 1}. ${c.repoName}/${c.filePath}:${c.startLine} (score: ${sc.score.toFixed(3)}, source: ${sc.source})\n${links[i] ? `${links[i]}\n` : ''}\`\`\`${c.language}\n${c.content}\n\`\`\``;
    }).join('\n\n');

    return toolText(`Found ${result.chunks.length} results for "${query}" (${result.totalTokens} tokens):${noteLines}\n\n${text}`);
  } catch (err) {
    outcome = 'error';
    metrics.errors.inc({ kind: 'search' });
    const msg = err instanceof Error ? err.message : String(err);
    return toolError(`Search failed: ${msg}`);
  } finally {
    const mode = METRIC_MODE[name];
    metrics.queriesTotal.inc({ mode, outcome });
    metrics.queryDuration.observe((Date.now() - started) / 1000, { mode });
  }
}

/** `entity` names this chunk: its own name, or `Class.member` for a member. */
function namesEntity(c: { entityName?: string; parentEntity?: string }, entity: string): boolean {
  return c.entityName === entity || (!!c.parentEntity && `${c.parentEntity}.${c.entityName}` === entity);
}

/** Fetch source for one entity by qualified name: the vector store, else the repo's chunk file. */
async function handleGetCodeSnippet(
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult> {
  let repo = args.repo as string | undefined;
  let file = args.file as string | undefined;
  let entity = args.entity as string | undefined;

  if (typeof args.id === 'string') {
    const parts = (args.id as string).split('::');
    repo = parts[0];
    if (parts.length >= 3) { file = parts[1]; entity = parts.slice(2).join('::'); }
    else if (parts.length === 2) { file = parts[1]; }
  }
  if (!repo || !file) {
    return toolError('get_code_snippet: provide id="repo::file::entity" or repo + file (entity optional).');
  }

  try {
    // Primary: indexed lookup in the vector store (scalar indexes on
    // repoName/filePath/entityName) — one bounded query instead of streaming
    // the repo's chunk file per call (a GridFS download on remote backends).
    // The retriever is cached + generation-invalidated.
    const esc = (v: string) => v.replace(/'/g, "''");
    let matches: Array<{ repoName: string; filePath: string; entityName?: string; startLine?: number; endLine?: number; language?: string; content: string }> = [];
    try {
      const store = (await getRetriever(ctx.projectName, resolvedKnowledgeConfig())).vectorStore;
      let scored = await store.getChunksByEntity([
        { repoName: repo, filePath: file, ...(entity ? { entityName: entity } : {}) },
      ]);
      // Entity may live in a differently-named file — match by entity within repo.
      if (scored.length === 0 && entity) {
        scored = await store.searchByEntityName([entity], 5, `repoName = '${esc(repo)}'`);
      }
      matches = scored.slice(0, 5).map((sc) => sc.chunk);
    } catch { /* vector store unavailable — fall through to the chunk file */ }

    // Fallback for indexes that are built but not yet embedded (empty Lance
    // table): stream the repo's chunk file with early-exit through the blob port.
    if (matches.length === 0) {
      matches = await findChunksInProject(
        ctx.projectName,
        (c) => c.repoName === repo && c.filePath === file && (!entity || namesEntity(c, entity)),
        5,
        resolvedKnowledgeConfig(),
        repo,
      );
      if (matches.length === 0 && entity) {
        matches = await findChunksInProject(ctx.projectName, (c) => c.repoName === repo && namesEntity(c, entity), 5, resolvedKnowledgeConfig(), repo);
      }
    }
    if (matches.length === 0) {
      return { content: [{ type: 'text', text: `No snippet found for ${repo}::${file}${entity ? `::${entity}` : ''}` }] };
    }

    matches.sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
    const links = await linkLines(ctx, await getRetriever(ctx.projectName, resolvedKnowledgeConfig()).catch(() => null), matches);
    const text = matches.map((c, i) =>
      `### ${c.repoName}/${c.filePath}:${c.startLine}-${c.endLine}${c.entityName ? ` — ${c.entityName}` : ''}\n${links[i] ? `${links[i]}\n` : ''}\`\`\`${c.language ?? ''}\n${c.content}\n\`\`\``,
    ).join('\n\n');
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return toolError(`Failed to read chunks: ${msg}`);
  }
}

/** A note for each repo among `repos` that the side index holds at an older
 *  state because its latest changes failed verification. */
export async function staleNotes(ctx: ServerContext, repos: string[]): Promise<string[]> {
  const present = new Set(repos);
  if (present.size === 0) return [];
  const quarantined = (await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig())) ?? [];
  return quarantined.filter((q) => present.has(q.repo)).map((q) =>
    `Note: results from ${q.repo} may be stale: its latest changes failed index verification, so it is served as of ${q.lastGoodCommit ? `commit ${q.lastGoodCommit.slice(0, 12)}` : 'its last published state'} (stale for ${staleFor(q.staleForSeconds)}).`);
}
