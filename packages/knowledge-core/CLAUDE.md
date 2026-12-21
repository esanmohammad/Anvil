# CLAUDE.md — `@esankhan3/anvil-knowledge-core`

Guidance for Claude Code when working inside `packages/knowledge-core/`. The
shared knowledge stack consumed by `@esankhan3/anvil-cli` and
`@esankhan3/code-search-mcp`. Owns chunking, AST parsing, embeddings, vector
store, hybrid retrieval, project graph, structural hashing, repo profiling.

## What this package owns

### Chunking + walking + AST
- `chunkRepo` / `chunkChangedFiles` (`src/chunker.ts`) — splits files at
  definition boundaries: from tree-sitter for the 11 parsed languages
  (top-level definitions and class members, `parentEntity` = the class;
  in JS/TS also every top-level `const` / `let` / `var` — `entityType`
  `const`, or `function` for a function value — except `require(…)`
  bindings, and `.d.ts` ambient declarations, so a leading import block
  ends at the first declaration), regex patterns otherwise. Definitions
  inside a function body (named or anonymous) or a top-level variable's
  value stay in their parent's chunk; an oversized chunk is split by size,
  but a part ends before the last nested function / method it holds, so
  the next part starts at it, is named after it and has `parentEntity` =
  the outer entity (other parts are `name$N`). A definition's leading
  comments / decorators belong to its chunk. Chunk ids are
  `hash(repoName, filePath, startLine, endLine)`; `CHUNK_ID_VERSION` (= 3)
  is bumped when ids or boundaries change.
  `chunkChangedFiles` returns the whole repo's `fileIndex` (cached entries
  minus the diffed paths, plus the re-chunked ones).
- `walkDir` / `langFromExt` / `extractImports` / `extractNamedImports` /
  `isSourceFile` / `isIgnoredPath` (`src/file-walker.ts`) — directory walker
  (built-in skip dirs + `chunking.ignorePatterns` path segments), language
  detection, import extraction (`import … from` and `require(…)`).
- `initTreeSitter` / `parseFile` / `supportedLanguages`
  (`src/tree-sitter-parser.ts`) — `web-tree-sitter` WASM parsing for TS,
  JS, TSX, Go, Python, Rust, Java, PHP, C#, Ruby, Kotlin; grammars from
  `@vscode/tree-sitter-wasm` (Kotlin: `grammars/tree-sitter-kotlin.wasm`, vendored, MIT), queries compiled once per
  grammar. A grammar that fails to load is reported once and callers fall
  back to regex. C# properties and Kotlin class properties are `method`
  entities with their type as parent; C# namespaces and Ruby modules are
  `module`; a Ruby bare call with no receiver or arguments parses as an
  identifier, so it is not a call site. A file parses within 1.5 s and 2,000,000
  chars, else `parseFile` returns null (callers use regex) and
  `treeSitterFallbackCount()` counts it.
  Entities (with `local` = inside a function body), imports, call sites
  and type references (AST type identifiers, `new X`, capitalised JSX
  tags; Go `pkg.Type` keeps `pkg` as `qualifier`), each with its innermost
  containing entity.
- `getAllChanges` / `getChangedFilesList` / `getDeletedFilesList`
  (`src/git-diff.ts`) — `git diff --name-status` parsing for incremental
  indexing, filtered to the walker's `isSourceFile`. Returns
  `{ added, modified, deleted, renamed, fallbackToFull }`.

### Graph
- `buildAstGraph` / `incrementalGraphUpdate` / `generateGraphReport`
  (`src/ast-graph-builder.ts`) — per-repo entity + import graph with
  6-phase build (workspace nodes, entity extraction, import resolution,
  type refs, call disambiguation, inheritance, contains edges). Node ids
  are `file::entity`, class members `file::Class.member` (label = the
  member name) so same-name methods of different classes stay distinct;
  JS/TS top-level variables are `const` nodes. Calls and type refs start at
  the entity that makes them (module-level code, e.g. a `describe`
  callback: the file); a Go `pkg.Type` resolves only to the `Type`
  declared in a directory named `pkg`.
- `createSystemGraphSqliteWriter` / `openSystemGraphStore`
  (`src/graph-store.ts`) + `getGraphStore` (`src/storage/resolve.ts`) — the
  merged system graph. `buildKB` streams each repo's nodes/edges and the
  cross-repo edges into `system_graph.sqlite` (better-sqlite3, else
  `node:sqlite`) — a full rebuild, written to `system_graph.sqlite.tmp` and
  renamed over the live file at finalize, so readers never see a partial
  graph. `openSystemGraphSqliteUpdater` updates the live file in one write
  transaction instead: `removeRepos(changed ∪ removed)` → `addRepoGraph` per
  changed repo → `replaceCrossRepoEdges(all)` → `finalize`, leaving the same
  nodes / edges / degrees as a full rebuild (it shares the writer's insert
  code; `edges.cross_repo` marks the cross-repo edges it replaces); null for a
  missing file, one not at `meta.schemaVersion`, or one without `nodes_fts` /
  `key_tail` (→ full rebuild). `buildKB` doesn't call it.
  `GraphStore` serves slice queries (callers, dependencies,
  dependents, cross-repo edges, neighbors — per key, or batched as
  `neighborEdges` with a row limit) to the retriever's graph expansion
  and the MCP graph tools. Edges keep `type`, `confidence` and (cross-repo)
  `evidence`. Exact name resolution is case-sensitive and wildcard-free,
  accepts a full `repo::file::entity` id, and is index-backed (`nodes.label`
  + `nodes.key_tail`; a file written before `key_tail` existed is scanned
  until the next index rebuilds it). Fuzzy resolution (case-insensitive
  substring of symbol labels) reads `nodes_fts`, a contentless FTS5 trigram
  index over `nodes.label` the writer builds at finalize, in rowid order up
  to `limit`; a file without it (written before it existed, or by a driver
  without FTS5 / trigram) is scanned up to `limit`, never altered. A fuzzy
  term under `FUZZY_MIN_CHARS` (3) characters matches exactly. `searchNodes`
  narrows a plain-substring name through the same index; `dependents` treats
  `SYMMETRIC_EDGE_TYPES` (shared topic / table / key / bucket / type /
  constant / env var / npm dep) as two-way; `crossRepoEdges` includes
  same-repo `workspace-dep` edges.
- `ProjectGraphBuilder` (`src/project-graph-builder-core.ts`) — in-memory
  `graphology` directed multi-graph with Louvain communities; namespaces
  nodes as `<repo>::<id>`. `buildKB` uses it only when no SQLite driver
  loads (then writes `system_graph_v2.json`).
- `buildProjectGraph` / `loadProjectGraph` / `loadProjectSummary` /
  `getProjectGraphStatus` / `estimateProjectGraphCost`
  (`src/project-graph-builder.ts`) — LLM-powered semantic project graph,
  built only by the CLI `graph` command. Its cross-repo edge input comes
  from the system graph store (`system_graph.sqlite`, or the JSON
  fallback).
- `detectCrossRepoEdges` (`src/cross-repo-detector.ts`) — 14 strategies,
  split into `extractCrossRepoSignals(repoPath)` (per-repo tree scan, runs in
  the worker while the clone exists, persisted as `<repo>/signals.json`) +
  `correlateCrossRepoEdges(signals, workspaceMaps)` (pure data join — partial
  cycles correlate stored signals without cloning unchanged repos; hash joins
  on the shared value, O(signals + edges), not O(repos²))
  for inter-repo edges (npm/workspace deps, shared types, env vars, shared
  events/topics, HTTP routes, gRPC services, DB schemas, Redis keys, S3
  buckets, OpenAPI contracts, docker-compose + k8s service refs — both
  emitted as `http` — and shared constants). Signal file paths are
  repo-relative (`CROSS_REPO_SIGNALS_VERSION` = 2), so edge endpoints share
  the code graph's file keys. HTTP clients include template-literal URLs
  (`${…}` → `:param`); env vars come from `.env` templates and env reads in
  code (TS/JS, Go, Python, Java), minus runtime generics and vars read by
  more than max(5, 25%) of repos.
- `detectSemanticEdges` (`src/semantic-edge-detector.ts`) — LLM-inferred
  edges between repos. Exported only; `buildKB` doesn't call it.
- `findRelatedNodes` + helpers (`src/graph-query.ts`) — graph traversal.
- `graph-metrics.ts` — quality reports.

### Workspace + structural
- `detectWorkspace` / `detectTsconfigAliases` (`src/workspace-detector.ts`)
  — universal monorepo discovery via declarative manifest registry. Adds
  one ecosystem = one entry.
- `computeStructuralHash` / `computeStructuralHashes` /
  `deduplicateByStructure` (`src/structural-hasher.ts`) — canonicalize
  source (strip comments, collapse whitespace, normalize identifiers),
  SHA-256 the result. Used for `@anvil/memory-core` drift detection; the
  indexer does not dedup chunks (every repo keeps its own copy of shared
  code — retrieval collapses byte-identical results at query time).

### Retrieval
- `HybridRetriever` (`src/retriever.ts`) — vector ⫽ BM25 ⫽ literal tiers
  (entityName exact/substring for bare identifiers, exact phrase for
  multi-token queries) → weighted RRF (`CODE_SEARCH_RRF_K`, default 10) +
  exact-symbol pin + dedupe + per-file cap → one-hop AST expansion (≤ 100
  neighbour rows per seed) → optional cross-encoder rerank. Expansion runs only when a reranker is
  configured or the fused pool can't fill `maxChunks`; its chunks are
  appended after the fused pool.
- `VectorStore` (`src/vector-store.ts`) — LanceDB-backed; supports
  vector + FTS search, file-level deletes, FTS index build when missing or
  under an older config's name (`ensureFtsIndex`; `optimize()` keeps it
  current), IVF vector index build / in-place retrain (`ensureVectorIndex`),
  `vectorIndexState`. BM25 also matches words fused into camelCase
  identifiers: a `contentSplit` column (`identifierParts`) has its own FTS
  index, and `fullTextSearch` sums matches on both columns. The substring
  tier (`searchByEntitySubstring`) reads a trigram FTS index on `entityName`
  (`ILIKE` scan until a writer has built it). Columns added
  after a table was created are backfilled in SQL by the next writer
  (`ensureColumns`) — no re-embed.
- Query executor seam (`src/table-executor.ts`) — the search read methods
  (`vectorSearch`, `fullTextSearch`, `searchByEntityName` /
  `searchByEntitySubstring`, `phraseSearch`, `getByIds`,
  `getChunksByEntity`, `getChunksByFile`, `getStats` / `hasData`) build a
  `QuerySpec` (`vector` / `fts` / `match` / `phrase` / `scan`, every one
  with explicit `select` columns, never `vector`) and run it on a
  `TableExecutor` (`run` → rows as `.toArray()` gives them, `runArrow` →
  Arrow IPC stream bytes, `listIndices`, `countRows`). `buildQuery(table,
  spec)` is the only place a spec becomes a LanceDB query; `LocalExecutor`
  runs it on the store's own table. Filters, the two-query FTS merge,
  batching, ranking and row → chunk mapping stay in `VectorStore`; write-path
  methods and the writer-only reads (`getChunkIds`, `getFileRowHashes`,
  `getVectorsByContentHash`, `vectorSearchExactIds`) use the table directly.
  `VectorStore.withExecutor(executor, indexConfig?)` is a read-only store on
  any executor that opens no LanceDB connection: `init()` does nothing and
  write-path methods throw (`indexConfig` sets nprobes / refineFactor as for
  a store opened with a path). Wire codecs: `encodeQuerySpec` / `decodeQuerySpec` (spec
  JSON + the query vector as Float32 bytes) and `arrowToIPC` /
  `rowsFromIPC`, which use LanceDB's own CommonJS `apache-arrow` (the ESM
  build's IPC writer writes nothing for LanceDB's tables).
- Search host (`src/search-host/`) — one process runs the LanceDB reads
  of other processes, so one Session cache serves them all (code-search-mcp
  runs it for its cluster workers behind `CODE_SEARCH_SEARCH_HOST=1`).
  `protocol.ts`: frames `u32 frameLen | u32 headerLen | header JSON | body`
  (big-endian, `MAX_FRAME_BYTES` 64 MB) on a Unix socket; requests
  `{id, op: run|listIndices|countRows|stats, project, spec}` with the query
  vector as the body, replies `{id, ok, error?, retryable?, result?,
  noTable?}` with Arrow IPC bytes for `run`; `FrameDecoder` handles split
  and coalesced reads and throws `FrameError` on an oversized or malformed
  frame. `server.ts:startSearchHost({socketPath, config, maxQueries=32,
  maxVectorQueries=8, pollMs=30 s})`: unlinks a stale socket file, listens
  with mode 0600, opens each project's table on first use through
  `resolveVectorTarget` on connections sharing one Session (the budget's
  `sharedSession`, else one `Session.default()`), lazy consistency. A table
  moves to the writer's latest version only when `indexFingerprint` (the
  `index_generation` blob) changes, checked every `pollMs`, or on
  `refresh(project?)` — it reopens the table on its connection rather than
  `checkoutLatest()`, which only moves forward and never sees a table the
  writer re-created (corrupt-store heal); queries already running keep
  their snapshot. Queries beyond the limits wait (vector slot first, then a
  general one) and the wait is measured; `stats()` → memory,
  `mallocArenaMax` (this process's `MALLOC_ARENA_MAX`, null when unset),
  cache bytes/items and budget (`maxBytes`, from `config.storage.cache`
  via `lanceCacheBudget`; null = LanceDB's defaults), in flight, queued,
  queue wait and query time p50/p95/max (last 1000 queries), table
  versions. No table yet → `noTable` (no rows,
  `getStats()` null, as a store with no table). An oversized or malformed
  frame gets an id-0 error reply and the connection is closed.
  `client.ts`: `SearchHostClient` — one persistent connection per process
  (`searchHostClient(path)`), multiplexed by id, 30 s reply timeout; a
  request whose connection dropped (or a `retryable` reply) is retried once
  after reconnecting; connecting waits up to 10 s with backoff, then
  `SearchUnavailableError` ("search temporarily unavailable"), as does a
  reply timeout. `VectorStore`'s reads rethrow it (their catch-all `[]`
  is for LanceDB errors only), and `hasIndex` doesn't cache it. No local
  fallback. `RemoteExecutor(client, project)` is the `TableExecutor` on
  the host. `resolveStorage` builds `vectors` as
  `VectorStore.withExecutor(RemoteExecutor, indexConfig)` whenever
  `CODE_SEARCH_SEARCH_HOST_SOCKET` is set (only code-search-mcp's cluster
  workers get it; a writer must never have it).
- `maintainVectorIndex` / `planVectorIndex` / `readVectorIndexHealth`
  (`src/vector-index-maintenance.ts`) — write-path vector-index lifecycle:
  build at `minRows`, retrain once rows written since the last training
  reach `trainedRows × CODE_SEARCH_VECTOR_RETRAIN_RATIO` (default 0.3; 0
  disables), on an index-type config change, or once for an index with no
  training record; then `optimize()` — skipped on a run that wrote, deleted
  and trained nothing and left no row unindexed, since it rewrites every
  index (several GB at 1M rows); a run that wrote rows can't defer it, as
  phrase search sees only indexed rows (LanceDB 0.27.2,
  `unindexed-reads.test.ts`) and BM25 scans the unindexed ones (~7 ms a
  query per 1k rows); it prunes dataset versions older than
  `CODE_SEARCH_LANCE_RETENTION_HOURS` (default 1). It calibrates `nprobes`
  afresh after a (re)training, when the method or probe-query set changed
  (`calibrationKey`), or for an index never calibrated; and once rows written since the last
  calibration reach 10% of the table (new rows go to the existing
  partitions, so rows unlike the training data need more probes long before
  a retrain), never below the current count, as sampled probes come mostly
  from the repos a run changed; a failed growth attempt waits for the next
  10%. Calibration (`calibrateNprobes` in `vector-recall.ts`) walks
  up the recall@10 curve vs an exact scan (1, then ×√2 a step) and stops at
  the knee — the fewest probes with recall ≥ 0.90 where doubling adds under 2
  points — else at the fewest reaching 0.95, else every partition. Its probe
  queries are the real ones in `calibration_queries.json` (a JSON array of
  strings in the blob store) when present, else ~100 query-like texts the
  embed run samples (entity names, the names split into words, comment lines
  — short texts embed away from code chunks, so in-distribution probes would
  under-probe). Records training + health (unindexed rows, `nprobes`, its
  reason, curve and key) in `vector_index.json`, surfaced via
  `getStats().vectorIndex`; `getRetriever` applies the calibrated `nprobes`
  (`setCalibratedNprobes(calibratedNprobes(health))`, only a count of the
  current method) unless the index config or `CODE_SEARCH_VECTOR_NPROBES` sets
  one (default 150 when none).
- `createEmbeddingProvider` (`src/embedder.ts`) — 6 providers:
  `codestral` / `voyage` / `openai` / `ollama` / `gemini-oauth` /
  `openai-compatible`, plus `auto`.
- `createReranker` (`src/reranker.ts`) — 4 providers: `ollama` (default,
  model `qwen2.5-coder:7b`), `cohere`, `voyage`, `openai-compatible`.
  `none` → `null`.
- `classifyQuery` (`src/query-classifier.ts`) — `identifier` / `path` /
  `error-code` / `natural-language` / `mixed`; returns adaptive
  `{ vector, bm25, graph }` weights (the retriever reads `vector` / `bm25`;
  `graph` is unused).
- `QueryRouter` / `createQueryRouter` (`src/query-router.ts`) — embeds
  repo profiles + query, picks `'all'` or `'filtered'` strategy. The
  retriever consults it only when `CODE_SEARCH_AUTO_ROUTE=1` (off by
  default: its hard repo pre-filter cost exact-symbol recall), and
  `buildRetriever` builds it only then (building parses
  `profile_embeddings.json` synchronously, which blocked workers at swaps).

### LLM-driven
- `profileProject` / `loadProfile` / `loadAllProfiles` (`src/repo-profiler.ts`)
  — fingerprint files → LLM → `RepoProfile`. Cached by fingerprint hash.
  `buildKB` runs it only when `isLlmAvailable()`. Without `opts.model` it
  uses the configured model (`getLlmModel()` = `ANVIL_LLM_MODEL`), recorded
  as `profiledBy`.
- `inferServiceMesh` (`src/service-mesh-inferrer.ts`) — Phase A
  deterministic endpoint matching (similarity-scored) + Phase B LLM
  gap-fill for orphan repos (configured model, as for profiling): repos no
  edge links to another repo, code-signal edges (`knownEdges`) included and
  self-edges not, sent 25 per call from one domain with the most-connected
  repos of other domains as candidates, so each reply fits the output limit;
  each batch's complete answer is stored (`service_mesh_answers.json`) and
  reused while its prompt is unchanged. `buildKB` runs it only when
  `isLlmAvailable()`.
- `runLLM` / `runClaude` / `runGemini` / `isLlmAvailable` /
  `getLlmModel` / `resetLlmConfig` (`src/claude-runner.ts`) — **deprecated re-export**
  of `@anvil/agent-core`'s `single-shot.ts`. Kept so existing importers
  (repo-profiler, service-mesh-inferrer, rag-evaluator, indexer) keep
  working without rewrites.
- `rag-evaluator.ts` — generate answers from retrieved context, judge
  quality. Exported only; nothing in the repo calls it.

### Indexer entry points
- `KnowledgeIndexer` class (`src/indexer.ts`) — `buildKB` (chunks +
  graph + edges, no embedding) + `embedChunks` (incremental embedding)
  + `indexProject` (both).
- `discoverRepos(directoryPath)` — zero-config repo discovery (single
  git repo or scan-subdirs).
- `buildKBFromPath` / `embedFromPath` / `indexFromPath` — path-based
  facades. Each accepts an optional `config: KnowledgeConfig` in `opts`;
  when omitted, falls back to `loadKnowledgeConfig(project)`. Consumers
  (cli, dashboard, code-search-mcp) are expected to pass their fully-
  resolved config explicitly — see boundary rules in
  `docs/CODE-SEARCH-MCP-STANDALONE-PLAN.md`.
- `getRetriever(project, configOverride?)` — resolved `HybridRetriever`,
  cached per project + embedding + retrieval settings. On open, walks
  `<basePath>/<repo>/index_meta.json` and **hard-errors** if the recorded
  `embeddingProvider`, `embeddingModel` or `embeddingDimensions` differs
  from the resolved embedder (silent space mismatch returns garbage). A
  cached retriever re-checks `index_generation` every
  `CODE_SEARCH_RETRIEVER_TTL_MS` (default 30 s; 0 disables the check —
  `retrieverFreshnessMs()`). When it changed, a new retriever builds in the
  background and replaces the cached one once ready; searches keep the old
  one until then (it closes 30 s after the swap). `refreshRetriever(project)`
  does that now and resolves after the swap; `invalidateRetriever(project)`
  drops it now, so the next search waits for a rebuild.

### Config (P0–P2)
- **`KnowledgeConfig`** — typed config struct. `embedding` is a
  `EmbeddingProviderConfig` (`{provider, model?, dimensions?, apiKey?,
  baseUrl?, ollamaHost?}`), `chunking` is `{maxTokens, contextEnrichment,
  ignorePatterns?}` (path segments the indexer never reads), `retrieval.reranker` is a
  `RerankerProviderConfig` struct (`{provider, model?, apiKey?, baseUrl?,
  timeoutMs?}`) — back-compat: a bare string id is accepted and normalized
  via `normalizeRerankerConfig`. Provider unions
  (`EmbeddingProviderId`, `RerankerProviderId`) match the factory branches
  one-for-one (`provider-unions.test.ts` pins this).
- `loadKnowledgeConfig(project)` — yaml from
  `~/.anvil/projects/<project>/factory.yaml` (or `project.yaml`), then
  overlays `CODE_SEARCH_*` env vars via `applyEnvOverrides` — env wins over
  the yaml / passed config for every field (issue #6 fix,
  pinned by `env-overrides.test.ts`). Recognized env: `EMBEDDING_PROVIDER`,
  `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `EMBEDDING_API_KEY`,
  `EMBEDDING_BASE_URL`, `OLLAMA_HOST`, `RERANKER_PROVIDER`,
  `RERANKER_MODEL`, `RERANKER_API_KEY`, `RERANKER_BASE_URL`,
  `RETRIEVAL_MAX_CHUNKS`, `RETRIEVAL_MAX_TOKENS`, `AUTO_INDEX`.
- `cloneKnowledgeConfig(c)` — deep clone used by every override layer.
- `applyEnvOverrides(c)` — pure transformer, never mutates.
- `getKnowledgeBasePath(project)` — `CODE_SEARCH_DATA_DIR` →
  `ANVIL_HOME/knowledge-base` → `~/.anvil/knowledge-base`.
- `DEFAULT_CONFIG` — `embedding.provider='auto'`, `dimensions=1024`,
  `chunking.maxTokens=500`, `retrieval.maxChunks=8`, `maxTokens=12000`,
  `hybridWeights={vector:0.5, bm25:0.3, graph:0.2}`,
  `reranker={provider:'ollama'}` (now a struct), `autoIndex=true`.

### Provider classes — env reads are deprecated (P2)
Every embedder + reranker constructor takes `apiKey`/`baseUrl`/`ollamaHost`/
`timeoutMs` directly. `OpenAICompatibleEmbedder` also takes
`EmbeddingProviderConfig.headers` — extra headers on every request (e.g. a
gateway's access headers) that never replace `Content-Type`/`Authorization`. The classes still fall back to documented env vars
(`MISTRAL_API_KEY`, `VOYAGE_API_KEY`, `OPENAI_API_KEY`, `COHERE_API_KEY`,
`OLLAMA_HOST`, `CODE_SEARCH_EMBEDDING_BASE_URL` / `_MODEL` / `_API_KEY`,
`CODE_SEARCH_RERANKER_BASE_URL` / `_MODEL` / `_API_KEY`,
`RERANKER_MODEL`) for one release cycle, but each first read emits a
one-shot `[knowledge-core] DEPRECATED:` stderr warning via
`deprecatedEnv()`. Library env reads are removed in 1.0; consumers must
pass credentials through the config struct.

### P6 retrieval primitives (exported, not wired)
- `bm25-tokenizers.ts` — `tokenizerFor(language)`; per-language
  tokenizers for `typescript` / `javascript` / `python` / `go` / `rust` /
  `java` / `php` capture lang-significant tokens
  (Rust `'static`, Python `__init__`, Go receivers, Java `@Annotation`,
  PHP `$variable`). Unknown languages fall through to `genericTokenize`.
- `query-expander.ts` — `expandQuery(query, classification, llm, opts)`
  returns `{queries, weights}`. HyDE-lite: skips `identifier`/`path`/
  `error-code` types unless `forceExpand`; LRU 4096 / 10-min cache; uses
  any `LlmClient` adapter. `fuseRrf(rankings, weights, k=60)` merges
  expanded retrievals.
- `rerank-cache.ts` — `RerankCache` on-disk LRU keyed by
  SHA(query|chunkId|model). Default 50k entries, debounced 1s
  serialization.

None of the three is wired into `HybridRetriever` — the building blocks are
public so future surgery is local.

Public barrel: `src/index.ts`. Note: `tree-sitter-parser` re-exports are
explicit (not `*`) because it had a `computeStructuralHash` symbol that
collided with `structural-hasher`'s.

## Build + test

```sh
npm -w @esankhan3/anvil-knowledge-core run build   # tsc -b → dist/
npm -w @esankhan3/anvil-knowledge-core test        # tsc -b + node --test on dist/__tests__/
npm -w @esankhan3/anvil-knowledge-core run dev     # tsc -b --watch
```

Tests live in `src/__tests__/*.test.ts` and run from `dist/__tests__/`.

## Conventions

### Comment hygiene — delete stale comments when you touch code

Every comment must be true of the code **as it currently stands**. When a change makes a comment false, irrelevant, or obsolete, update or delete it **in the same edit** — this is not optional.
- Delete references to removed symbols / functions / files (e.g. a comment naming a deleted helper).
- Delete "this used to…", "for now / temporary", "Phase X pending", or "TODO (already done)" narration once it no longer matches reality.
- A comment describing a removed mechanism or a since-completed migration is **worse than no comment** — it actively misleads (humans and agents alike).
- History belongs in commit messages / ADRs, not in code comments. If a comment narrates the past instead of describing the present code, move it or delete it.

### Adding a new embedding provider

Implement `EmbeddingProvider` interface (`name`, `dimensions`, `embed`,
`embedSingle`) → add a class to `src/embedder.ts` → add a `case` to
`createEmbeddingProvider` → add the literal to `KnowledgeConfig.embedding.provider`.

### Adding a new reranker

Implement `Reranker` interface (`rerank`) → add a class to
`src/reranker.ts` → add a `case` to `createReranker`. Failures inside
the retriever are caught and fall back to RRF order.

### Adding a tree-sitter language

Add the grammar to `GRAMMAR_MAP` and its entity / import / call queries to
`queriesForLanguage` in `tree-sitter-parser.ts` (the `.wasm` must ship in
`@vscode/tree-sitter-wasm` — grammars must match web-tree-sitter's ABI),
add a case to `tree-sitter-parse.test.ts`, add language detection to
`langFromExt` in `file-walker.ts`, and ideally a structural-hasher
comment-style entry to `HASH_COMMENT_LANGS` / `SLASH_COMMENT_LANGS` in
`structural-hasher.ts`.

### Adding a cross-repo edge type

Add an extract function (per-repo tree scan → field on `CrossRepoSignals`)
plus a correlate strategy (join over the persisted signals) inside
`cross-repo-detector.ts`. Join on the shared value — `joinPairwise`
(symmetric, earlier repo = source) or `joinProviderConsumer` (directional)
are hash joins; never loop over repo pairs, an org-wide index has thousands
of repos. Normalize fuzzy values (e.g. route params → `:param`) at extract
time so the join stays exact. Extend the golden edge set in
`cross-repo-detector.test.ts`. `CrossRepoEdge.edgeType` is a closed string
union — add the new value to `types.ts`.

### Incremental indexing path

`buildKB` consults `index_meta.json` for each repo. It skips the repo when
`lastIndexedSha` matches `git rev-parse HEAD` **and** (local checkouts) the
uncommitted working-tree state matches the `workingTree` snapshot indexed
last time (`getWorkingTreeState`: path → content hash of every file
differing from HEAD) **and** its stored artifacts are current: `graph.json`,
`signals.json` at `CROSS_REPO_SIGNALS_VERSION`, chunks at
`CHUNK_ID_VERSION`. A repo on an older chunk version is re-chunked from
scratch (no file cache, nothing carried forward), so an upgrade that changes
chunking reaches every repo at once; only chunks whose text changed are
re-embedded (unchanged ones keep their id, or reuse by content hash).
Otherwise, at an unchanged HEAD the change
set is `diffWorkingTreeStates(indexed, current)` (new/changed edits, plus
reverted ones re-chunked back to HEAD); after new commits it is
`getAllChanges(repo, prevSha)` plus indexed edits no longer dirty → if
non-fallback + non-empty → `chunkChangedFiles` + `incrementalGraphUpdate`;
else full re-chunk (against the file cache) + full graph rebuild. Per-file
metadata lives in `fileIndex` inside `index_meta.json` and always lists
every file the repo has. Each repo's chunks live in its own
`<repo>/chunks.ndjson`, written only when the repo is re-chunked (a cycle's
chunk I/O tracks the changed repos); a partially re-chunked repo carries its
unchanged files' chunks forward from its own previous file, only while the
file is still in that index. An index written before per-repo files (one
project-wide `chunks.json`) is read as is and split once by the next cycle
that builds anything (`repo-chunks.ts`). The repo change checks run
concurrently (async git). A repo indexed last cycle (per `index_stats.json`)
but no longer in the workspace has its `<repo>/` artifacts deleted — even
when nothing else changed.

`embedChunks` is independently incremental: `buildKB` lists the repos whose
chunk files changed, or that were removed, in `embed_pending.json` (merged
into a list not yet applied), and the embed step diffs only those repos'
chunk files against their LanceDB ids, embeds the new chunks, deletes
removed repos' rows by repo name, then clears the list. A full pass over
every repo runs when the list is absent (an index from before it existed)
or the table is empty; totals come from `index_stats.json`.
Deleted and changed files are read from `deleted_files.json` (written by
`buildKB`; a repo's first index lists nothing): their rows are stale. Chunk
ids are position-keyed, so a changed file's new chunks can take a stale row's
id — the diff treats stale ids as not embedded (a stale row whose id and text
both come back is kept), and the stale rows are deleted after the embed loop
by exact `(id, contentHash)`. Rows of those repos whose ids their chunk files
no longer list (deletions a fallback re-chunk caught, older id schemes; in a
full pass, rows of any repo no longer indexed) are swept after the loop too;
a full pass that finds no chunks is never treated as "delete everything"
(the fs backend writes NDJSON via temp file + rename, so a crash can't leave
a truncated one). Until the sweep, stale and orphaned rows keep
their vectors available for **reuse by content**: each embed batch looks up
`contentHash` (SHA-256 of the embedded text; BTREE-indexed) and takes a
stored vector instead of a provider call. The first batch with hits embeds
one of those texts and compares (cosine > 0.99), so a provider / model /
dimension change never reuses a vector (a blocked probe text reuses nothing
that run). A chunk the provider refuses as blocked content
(`EmbeddingContentBlockedError`: "Content blocked: …", never retried) is
skipped and logged, not a failed run (`embedSkippingBlocked` halves the
request to find it); over max(50, 1% of the new chunks) the run fails as
before. Upgrades that change chunk ids,
unchanged functions in an edited file, and identical code in another repo
are not re-embedded. The
stale-file list is cleared once an embed applies it; `buildKB` merges into a
list not yet applied rather than overwriting it. Every embed run —
including one with nothing new to embed — ends with `maintainVectorIndex`
(build / due retrain / optimize unless the run was idle); the nothing-new path then bumps the index
generation because optimize prunes old dataset versions readers may still
hold. The embed step records `embeddingProvider` / `embeddingModel` /
`embeddingDimensions` in each repo's `index_meta.json`.

### Retrieval contract

`HybridRetriever.retrieve(query, opts?)`:

- `mode: 'vector'` / `'bm25'` — single-source shortcut, no fusion, no
  graph, no rerank. `'bm25'` (backs `search_exact`) puts the literal-tier
  hits ahead of the BM25 hits.
- `mode: 'vector+bm25'` / `'vector+graph'` / `'vector+bm25+graph'`
  (default) — fused pipeline; graph expansion only in the `+graph` modes.
- `repoFilter` (or `repos`) scopes the search. With neither, the query
  router filters repos only when `CODE_SEARCH_AUTO_ROUTE=1`.
- Query embedding cached for 10 min (LRU 4096: a hit refreshes recency, a
  full cache evicts the least recently used query), keyed by the embedder's
  name / model / dimensions plus the query, so embedders never share vectors.
- Returns `{ chunks, graphContext, totalTokens, query }`. `graphContext`
  is always `''`.

### Project layout on disk

```
<basePath>/<project>/
  deleted_files.json             # incremental embed cleanup hints
  embed_pending.json             # repos whose chunk files changed / were removed since the last embed
  system_graph.sqlite            # merged system graph (GraphStore)
  system_graph_v2.json           # merged graph as JSON — only when no SQLite driver loads
  index_stats.json               # stats rollup read by getStats()
  index_generation               # bumped per writer run; readers reopen on change
  profile_embeddings.json        # QueryRouter cache of embedded profiles
  PROJECT_GRAPH.json             # LLM-generated semantic graph (CLI `graph` command)
  PROJECT_SUMMARY.md             # human-readable companion
  lancedb/                       # vector store
  vector_index.json              # vector-index training + health (writer-maintained)
  <repo>/
    chunks.ndjson                # the repo's chunks (written by buildKB when re-chunked; read by embedChunks)
    profile.json                 # RepoProfile (cached by fingerprintHash)
    graph.json                   # per-repo AST graph
    signals.json                 # cross-repo signals, re-correlated on partial cycles
    GRAPH_REPORT.md              # quality report
    index_meta.json              # { lastIndexedSha, workingTree, lastIndexedAt, files, chunkCount, chunkIdVersion,
                                 #   embeddingProvider, embeddingModel, embeddingDimensions, workspacePackages }
```

## Things that don't exist (intentionally)

- No vendor LLM SDK — `runLLM` / `runClaude` / `runGemini` shim through
  to `@anvil/agent-core`'s `single-shot.ts`.
- No agentic LLM client inside knowledge-core. Anything LLM-driven
  (repo profiling, service mesh inference, RAG eval, project graph)
  goes through the deprecated `claude-runner.ts` shim → agent-core.
- No graph database server. The system graph is an embedded SQLite file
  (`system_graph.sqlite`) queried in-process; `graphology` + Louvain back
  only the no-SQLite fallback.
- No cli/mcp coupling — both consumers re-export this package's
  surface; the package itself doesn't depend on either.

## Where to look first

- Indexing flow end-to-end? `src/indexer.ts:KnowledgeIndexer.buildKB`
  is the step-by-step orchestrator.
- Retrieval end-to-end? `src/retriever.ts:HybridRetriever.retrieve` is
  the whole pipeline, ~200 LOC.
- Chunking strategy? `src/chunker.ts:chunkFile` (tree-sitter boundaries,
  regex fallback, leading annotations, size splits at nested definitions).
- Cost / pricing for LLM-driven phases? Goes through agent-core's
  `cost.ts` via the runner shim.
- Provider auto-detect? `embedder.ts:createEmbeddingProvider` `case 'auto':`.

## Architecture + flow docs

- `ARCHITECTURE.md` — module map, type surface, layered design.
- `FLOW.md` — sequence diagrams: indexing, retrieval, profiling,
  service mesh, project graph generation.
