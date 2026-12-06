# `@esankhan3/anvil-knowledge-core` — Architecture

Reference for what physically lives in `packages/knowledge-core/src/` and how
the modules wire together. No future-tense roadmap content — only what
compiles today.

## 1. Layered module map

```
                ┌──────────────────────────────────────────────────────┐
                │ Consumers: @esankhan3/anvil-cli, code-search-mcp     │
                └──────────────────────────────────────────────────────┘
                                        │
                                        ▼
              ┌─────────────────────────────────────────────────────┐
              │ src/index.ts — public barrel                        │
              └─────────────────────────────────────────────────────┘
                                        │
                                        ▼
        ┌──────────────────────────────────────────────────────────────┐
        │ Indexer + path-based facades (src/indexer.ts)                │
        │   KnowledgeIndexer.buildKB / .embedChunks / .indexProject    │
        │   buildKBFromPath / embedFromPath / indexFromPath            │
        │   discoverRepos / getRetriever                               │
        └──────────────────────────────────────────────────────────────┘
                │              │              │             │
                ▼              ▼              ▼             ▼
        ┌──────────────┐ ┌──────────────┐ ┌────────────┐ ┌──────────────┐
        │ Chunking     │ │ Graph        │ │ Retrieval  │ │ LLM-driven   │
        │ + walking +  │ │ AST + cross- │ │ Hybrid 4-  │ │ profile +    │
        │ tree-sitter  │ │ repo + LLM   │ │ phase      │ │ service-mesh │
        │ + git-diff   │ │ project graph│ │ pipeline   │ │ + project    │
        │              │ │              │ │            │ │ graph + RAG  │
        └──────────────┘ └──────────────┘ └────────────┘ │ eval         │
                │              │              │         └──────────────┘
                │              │              │                │
                ▼              ▼              ▼                ▼
        ┌──────────────┐ ┌──────────────┐ ┌────────────┐ ┌──────────────┐
        │ chunker.ts   │ │ ast-graph-   │ │ retriever  │ │ runLLM (shim │
        │ file-walker  │ │  builder     │ │ vector-    │ │ to @anvil/   │
        │ git-diff     │ │ project-     │ │  store     │ │ agent-core)  │
        │ tree-sitter- │ │  graph-      │ │ embedder   │ │              │
        │  parser      │ │  builder     │ │ reranker   │ │              │
        │ structural-  │ │ cross-repo-  │ │ query-     │ │              │
        │  hasher      │ │  detector    │ │  classifier│ │              │
        │ workspace-   │ │ semantic-    │ │ query-     │ │              │
        │  detector    │ │  edge-       │ │  router    │ │              │
        │              │ │  detector    │ │            │ │              │
        │              │ │ graph-query  │ │            │ │              │
        │              │ │ graph-       │ │            │ │              │
        │              │ │  metrics     │ │            │ │              │
        └──────────────┘ └──────────────┘ └────────────┘ └──────────────┘
                                        │
                                        ▼
                ┌────────────────────────────────────────────┐
                │ types.ts (canonical interfaces)            │
                │ config.ts (KnowledgeConfig + DEFAULT)      │
                └────────────────────────────────────────────┘
```

## 2. Type surface (`src/types.ts`)

### 2.1 `CodeChunk`

Atomic unit of knowledge.

```ts
interface CodeChunk {
  id: string;                    // sha256(filePath + startLine + endLine)
  filePath: string;              // relative to repo root
  repoName: string;
  project: string;
  startLine: number;
  endLine: number;
  content: string;               // raw source
  contextPrefix: string;         // file path, scope chain, imports
  contextualizedContent: string; // contextPrefix + '\n' + content (what gets embedded)
  language: string;
  entityType: 'function' | 'class' | 'method' | 'interface' | 'type' | 'const' | 'module' | 'import' | 'block';
  entityName?: string;
  parentEntity?: string;         // the class of a member; the outer entity of a split part named after a nested definition
  tokens: number;                // chars / 4
  imports: string[];
  exports: string[];
  embedding?: number[];
}
```

### 2.2 `CrossRepoEdge.edgeType`

`shared-type` | `shared-dep` | `api-contract` | `event-schema` | `kafka` |
`http` | `grpc` | `database` | `env-var` | `npm-dep` | `workspace-dep` |
`workspace-import` | `llm-inferred` | `redis` | `s3` | `proto` |
`docker-compose` | `k8s-service` | `shared-constant`.

Emitted: the 14 detector strategies produce `npm-dep`, `shared-type`,
`env-var`, `event-schema`, `http` (routes, docker-compose and k8s service
refs), `workspace-dep`, `grpc`, `database`, `redis`, `s3`, `api-contract`
and `shared-constant`; the service-mesh inferrer adds `kafka`, `http`,
`grpc`, `database`, `redis`, `s3` and `llm-inferred`. `shared-dep`,
`workspace-import`, `proto`, `docker-compose` and `k8s-service` are
declared but never emitted.

### 2.3 `RepoProfile` + `ServiceEndpoint`

```ts
interface RepoProfile {
  name, role, domain, description, technologies[];
  exposes: ServiceEndpoint[];        // HTTP, Kafka topics produced, gRPC, ...
  consumes: ServiceEndpoint[];
  entryPoints: string[];
  profiledAt, profiledBy;
  fingerprintHash: string;           // skip re-profile if unchanged
}

interface ServiceEndpoint {
  type: 'http' | 'grpc' | 'kafka-producer' | 'kafka-consumer' | 'database'
       | 'redis' | 's3' | 'websocket' | 'cron' | 'other';
  identifier: string;                // topic / path / table
  description: string;
}
```

### 2.4 `GraphifyOutput` + `ProjectGraph`

`GraphifyOutput { nodes: GraphifyNode[], links: GraphifyEdge[] }` — the
per-repo on-disk graph format (`<repo>/graph.json`).

`ProjectGraph` — LLM-generated semantic project understanding:
`{ meta, architectureSummary, repoRoles, communityLabels,
relationships, keyFlows }`.

### 2.5 `WorkspaceMap`

```ts
interface WorkspacePackage { name, path, relativePath, ecosystem, manifestFile, dependencies[] }
interface WorkspaceMap     { repoPath, packages, nameToPackage, pathAliases }
```

### 2.6 `RetrievalResult` + `IndexStats`

```ts
interface ScoredChunk { chunk: CodeChunk; score: number; source: 'vector'|'bm25'|'graph'|'fused' }
interface RetrievalResult { chunks: ScoredChunk[]; graphContext: string; totalTokens: number; query: string }
interface IndexStats { project, repos[], totalChunks, totalTokens, embeddingProvider, embeddingDimensions, crossRepoEdges, lastIndexed, indexDurationMs }
```

## 3. Config (`src/config.ts`)

```ts
interface KnowledgeConfig {
  embedding: { provider, model?, dimensions?, apiKeyEnv? };
  chunking: { maxTokens, contextEnrichment };
  retrieval: { maxChunks, maxTokens, hybridWeights, reranker };
  autoIndex: boolean;
}
```

`DEFAULT_CONFIG`:

| Field | Default |
|---|---|
| `embedding.provider` | `'auto'` |
| `embedding.dimensions` | `1024` |
| `chunking.maxTokens` | `500` |
| `chunking.contextEnrichment` | `'structural'` |
| `retrieval.maxChunks` | `8` |
| `retrieval.maxTokens` | `12000` |
| `retrieval.hybridWeights` | `{ vector: 0.5, bm25: 0.3, graph: 0.2 }` |
| `retrieval.reranker` | `{ provider: 'ollama' }` |
| `autoIndex` | `true` |

Knowledge base path resolution (`getKnowledgeBasePath(project)`):

1. `CODE_SEARCH_DATA_DIR` (Docker / production)
2. `ANVIL_HOME/knowledge-base`
3. `~/.anvil/knowledge-base`

`loadKnowledgeConfig(project)` reads
`<anvilHome>/projects/<project>/factory.yaml` (or `project.yaml`),
falls back to `DEFAULT_CONFIG`.

## 4. Chunking + walking (`src/chunker.ts`, `src/file-walker.ts`)

### 4.1 `walkDir`

Recursive directory walker. `isSourceFile(name)`: `SOURCE_EXTENSIONS =
.ts, .tsx, .js, .jsx, .py, .go, .rs, .java, .php` plus the infra formats
`.sh, .bash, .yaml, .yml, .tf, .hcl, .toml` (whole-file chunks), and
`SOURCE_FILENAMES = Dockerfile (+ Dockerfile.*), Makefile, Jenkinsfile`.
`SKIP_DIRS = node_modules, dist, build, .git, vendor, __pycache__, .next`,
plus any `chunking.ignorePatterns` segment (`isIgnoredPath`).

`langFromExt(ext)` → language string. `extractImports(lines, lang)` —
import path strings (`import … from` and `require(…)` for TS/JS).
`extractNamedImports` — `{ source, names[] }`.

### 4.2 `chunkRepo` / `chunkChangedFiles`

Boundaries come from tree-sitter for the 8 parsed languages: every
top-level definition and class member starts a chunk (methods get
`parentEntity` = their class). In JS/TS that includes every top-level (or
exported) `const` / `let` / `var` — `entityType` `const`, or `function`
when its value is an arrow / function expression — except a
`x = require(…)` binding, and `.d.ts` ambient declarations (`declare
const` / `function`, a `declare module` block's exports). So a leading
import block (imports, `require`s) ends where the first declaration
starts. A definition inside a function body (named or anonymous callback)
or inside a top-level variable's value stays in its parent's chunk.
Without a grammar (or a parse with no entities) the per-language regex
`BoundaryPattern[]` (TS/JS, Python, Go, Rust, Java) is the fallback.
Each boundary then moves up over the comment / doc-comment / decorator /
attribute lines directly above it, so a definition's leading annotations
belong to its chunk. Config formats (yaml, hcl, toml) are whole-file chunks.
Oversized content is split by size at line boundaries; a part that would
overflow ends instead before the last nested function / method definition
it holds (also moved up over its annotations), so the next part starts at
that definition and is named after it, with `parentEntity` = the outer
entity. Other parts are `name$<part number>` (`name$1`, `name$2`, …).
Chunk id = `sha256(repoName \0 filePath \0 startLine \0 endLine)[0:16]`.
`CHUNK_ID_VERSION` (= 3) is bumped when ids or boundaries change, so buildKB
re-chunks already-indexed repos once.

`chunkChangedFiles(repo, name, project, cfg, gitDiff, onChunk?, cachedFiles?)`
— chunks `gitDiff.added + gitDiff.modified`; its `fileIndex` is
`cachedFiles` minus every diffed path plus the re-chunked files, i.e. the
whole repo.

Returns `{ chunks, fileIndex, deletedFiles, changedFiles }`.

## 5. Tree-sitter (`src/tree-sitter-parser.ts`)

`web-tree-sitter` WASM with grammars from `@vscode/tree-sitter-wasm`
(ABI 14/15). Languages: TypeScript, JavaScript, TSX, Go, Python, Rust, Java,
PHP. Lazy-loaded via `initTreeSitter()`; queries are compiled once per
grammar. A grammar that fails to load is reported once on stderr and
`parseFile` returns null (callers use their regex fallback). Used by the
chunker (boundaries) and the AST graph builder (entities, imports, calls,
type references). A function directly inside a class / impl is a `method`
with that `parent`; an entity inside a function body is `local`. JS/TS
entities include top-level variables (type `const`, or `function` for a
function value; `require(…)` bindings excluded), function-valued variables
at any depth, and ambient `.d.ts` declarations. A call or type reference
belongs to its innermost containing entity. Type references come from AST
nodes, not text: type identifiers in annotations, fields, literals and
generics (TS, Go, Rust, Java; Python `type`; PHP `named_type`),
`new X(…)` (JS/TS/PHP) and capitalised JSX tags (JS/TSX) — never a
declaration's own name, a name in a string or comment, or a
namespace-qualified name (`React.FC`); a Go `pkg.Type` keeps `pkg` as its
`qualifier`.

Public API:

```ts
parseFile(filePath, content, language) → FileParseResult
  { entities: TreeSitterEntity[], imports: TreeSitterImport[],
    callSites: TreeSitterCallSite[], typeReferences: TreeSitterTypeRef[] }
parseFiles(files) → FileParseResult[]
supportedLanguages() → string[]
```

## 6. Git diff (`src/git-diff.ts`)

`getAllChanges(repoPath, prevSha)` runs `git diff --name-status
<prevSha>..HEAD`. Returns `GitDiff { added, modified, deleted, renamed,
fallbackToFull }`. `fallbackToFull = true` when git invocation fails.

`getChangedFilesList(diff)` = `[...added, ...modified]`. `getDeletedFilesList`
= `diff.deleted`.

Filtered to the walker's `isSourceFile`, so the incremental and full paths
agree on which files count.

## 7. Workspace detection (`src/workspace-detector.ts`)

Declarative manifest registry — one `ManifestDescriptor` per ecosystem.
Each entry: `filename`, `ecosystem`, `extractName`, `extractDeps`,
`extractWorkspaceGlobs`. Adding a new ecosystem = adding one entry.

`detectWorkspace(repoPath)` → `WorkspaceMap` with packages, name→package
map, and tsconfig path aliases.

## 8. Structural hasher (`src/structural-hasher.ts`)

Canonicalize source then SHA-256:

1. Strip comments (preserve string literals via placeholder swap).
2. Collapse whitespace.
3. Normalize identifiers (regex-based; upgrade path: tree-sitter).

Comment style by language: `HASH_COMMENT_LANGS` (python, ruby, bash,
shell, yaml) vs `SLASH_COMMENT_LANGS` (typescript, javascript, tsx,
jsx, go, rust, java, c, cpp, csharp, swift, kotlin, scala, dart, php).

```ts
computeStructuralHash(content, language) → { hash, canonicalSize }
computeStructuralHashes(chunks) → CodeChunk[] with hashes
deduplicateByStructure(chunks) → { unique, duplicates, savings }
```

Consumed by `@anvil/memory-core`'s drift detector — same canonical form,
same hash. The indexer does not dedup chunks with it: every repo keeps its
own copy of shared code (byte-identical results collapse at query time).

## 9. Embedders (`src/embedder.ts`)

| Class | Provider | Default model | Dim |
|---|---|---|---|
| `CodestralEmbedder` | Mistral | `codestral-embed-2505` | 1024 |
| `VoyageEmbedder` | Voyage AI | `voyage-code-3` | 1024 |
| `OpenAIEmbedder` | OpenAI | `text-embedding-3-large` | 1024 |
| `OllamaEmbedder` | Ollama | `bge-m3` | 1024 (per-model table) |
| `GeminiOAuthEmbedder` | Gemini (OAuth or API key) | `text-embedding-004` | 768 |
| `OpenAICompatibleEmbedder` | Custom OpenAI-compat | env-driven | env-driven |

`createEmbeddingProvider({ provider, model?, dimensions? })` switches on
provider. `'auto'` order:

1. `CODE_SEARCH_EMBEDDING_BASE_URL` set → `OpenAICompatibleEmbedder`
2. Ollama running → `OllamaEmbedder`
3. `MISTRAL_API_KEY` → `CodestralEmbedder`
4. `OPENAI_API_KEY` → `OpenAIEmbedder`
5. `VOYAGE_API_KEY` → `VoyageEmbedder`
6. `GOOGLE_API_KEY` / `GEMINI_API_KEY` → `GeminiOAuthEmbedder`
7. gemini CLI authenticated → `GeminiOAuthEmbedder`
8. throw

`batchEmbed(provider, texts, batchSize=50, delayMs=100)`.

## 10. Vector store (`src/vector-store.ts`)

LanceDB-backed. Lazy `import('@lancedb/lancedb')` so a missing native
dep is a runtime error, not a load-time crash.

API:

| Method | Purpose |
|---|---|
| `init({ healCorrupt? })` | open the `chunks` table (the write path drops a corrupt one); FTS is built on the write path only (`ensureFtsIndex`) |
| `upsertChunks(chunks)` | replace the rows with these ids, insert the rest |
| `addChunks(chunks)` | additive insert |
| `vectorSearch(embedding, { limit, filter })` | k-NN by embedding |
| `fullTextSearch(queryText, limit)` | LanceDB FTS BM25 |
| `getByIds(ids)` | direct lookup |
| `getChunksByEntity(lookups)` | `{ repoName, filePath, entityName }` triples |
| `getChunksByFile(repoName, filePath)` | all chunks for a file |
| `deleteChunksByIds(ids)` | targeted delete |
| `deleteFileChunks(project, repo, filePaths)` | bulk file-level delete |
| `getFileRowHashes(project, repo, filePaths)` | `(id, contentHash)` of those files' rows |
| `getVectorsByContentHash(hashes)` | a stored vector per content hash found (embedding reuse) |
| `deleteRows(rows)` | delete exact `(id, contentHash)` rows |
| `getChunkIds(project)` | for incremental embed planning |
| `getStats()` / `hasData()` | row count |
| `ensureVectorIndex({ minRows, retrain })` | build the IVF vector index when absent (≥ `minRows`), or retrain it in place |
| `vectorIndexState()` | row count + the vector index's indexed / unindexed rows |
| `optimizeIndexes()` | fold appended rows into every index, compact, prune old versions |

Three FTS indexes:

- `contextualizedContent_idx` on `contextualizedContent` — positions (for
  phrase search), stop words kept.
- `contentSplit_idx` on `contentSplit` — the parts of the chunk's compound
  identifiers only (`identifierParts`: `verifyExpectedBacklogCount` →
  `verify Expected Backlog Count`; plain words, ALL_CAPS and punctuation
  dropped), so words fused into camelCase identifiers become terms without a
  plain word counting twice. No positions.
- `entityName_ngram_idx` on `entityName` — lowercased trigrams of the name,
  no stemming, punctuation kept. `searchByEntitySubstring` takes the rows
  holding every trigram of the query (shorter names rank first) and keeps those
  that contain it; with no such index yet (a table no upgraded writer has
  touched) or a query under 3 characters it scans with `ILIKE` — about 140 ms
  at 1.15M rows, the slowest search tier before the index.

`fullTextSearch` sums a match of the query on the first and of its
camelCase-split form on the second (words containing `_` stay off the split
query — the tokenizer already splits them on the original column). They run as
two searches whose top rows are merged by id (one `BooleanQuery` over both cost
~1.5× the pair at 1M rows). For a single identifier the split form must match
all its parts (`getUserById` reaches `getUserByIdOrThrow`, not every row with a
`get…` and an `…Id`); multi-word queries match any. On a table with no
`contentSplit_idx` it searches the original column only.

The write path builds each index once; `optimize()` folds later appends in,
and until then they are still found by term search (not by phrase search). An
index name stands for its config: a config change ships with a new name, and
`ensureFtsIndex` builds the new index then drops the old. Before that it adds
any derived column an older writer's table lacks (`ensureColumns`, also run
before the first add): the column is computed in SQL from existing columns, so
the migration writes only the new column's files — no re-embedding, no row
rewrite.

The vector index (IVF_FLAT, or IVF_PQ when `storage.vector.lancedb.index` is
set) is managed by `vector-index-maintenance.ts` on the write path. It is built
once the table reaches `minRows`, and `optimize()` folds appends into the
existing centroids. `optimize()` rewrites every index each call (several GB at
1M rows, kept until versions older than `CODE_SEARCH_LANCE_RETENTION_HOURS`,
default 1, are pruned), so a writer run that wrote, deleted and trained
nothing, and left no row unindexed (`hasUnindexedRows`), skips it. The writer counts rows written since the last training and
retrains in place (`createIndex(..., { replace: true })`) once that reaches
`trainedRows × CODE_SEARCH_VECTOR_RETRAIN_RATIO` (default 0.3; 0 disables), when
the configured index type changes, or once for an index with no training
record. Training + health are recorded in `vector_index.json`.

Probes per query (`nprobes`) are calibrated per index, not fixed: partitions
grow as √rows, so a fixed count probes an ever smaller share, and short
queries (identifiers, a few words) embed away from code chunks — their nearest
centroids are often not where their nearest neighbours are (measured on the
bench corpus: recall@10 0.99 at 10 of 164 probes for chunk-vector queries,
0.58 for real queries). `maintainVectorIndex` calibrates afresh after each
(re)training, when the calibration method or probe-query set changed
(`calibrationKey`), or for an index never calibrated. It calibrates again on
the first run after a server start (`freshCalibration`, which code-search-mcp
passes until a run completes) — afresh with real queries, else never below
the current count — and once rows written since the last calibration reach 10% of the table
(`optimize()` files new rows under the existing centroids, so rows unlike the
training data, e.g. new repos, spread over partitions their queries don't
probe: recall on such rows fell to 0.61 after 0.9× growth in a test, well
before a retrain; rewritten rows count too, and a failed attempt waits for the
next 10%) — then never below the current count, since partitions only gain
rows and sampled probes come mostly from the repos a run changed.

The probe queries are the real search queries in `calibration_queries.json`
(a JSON array of strings in the project's blob store, e.g.
`<dataDir>/kb/<project>/calibration_queries.json`), when present, else ~100
query-like texts the embed run samples (entity names, the names split into
words, comment lines). `calibrateNprobes` measures their mean recall@10 against
an exact scan (`bypassVectorIndex`, one at a time so live searches keep the
disk) up a ladder of probe counts — 1, then ×√2 a step — and stops at the
knee: the fewest probes with recall ≥ 0.90 where doubling the probes adds less
than 2 points; else at the fewest reaching 0.95 (bisected within the last
step), which caps the count; else at every partition. Recall never falls as
probes rise, so nothing past one doubling above the answer is measured. On
dtsl-org (2.16M rows, 1,373 partitions) 16 real queries measured 0.90 at 70
probes, 0.93 at 100, 0.96 at 150, 200 and 300, and 0.97 at 474; the rule picks
150, where the sampled probes' 0.95 had needed 474. The record keeps the count,
its reason (`knee`/`target`/`floor`/`max`), the curve (recall and ms per query
at each count measured) and the key; the log line shows them, plus the recall
at `CODE_SEARCH_VECTOR_NPROBES` when that pins the count. Readers take the
count from `vector_index.json` only when its key is of the current method
(`calibratedNprobes`); precedence: index config `nprobes` →
`CODE_SEARCH_VECTOR_NPROBES` → calibrated → 150 (LanceDB caps it at the
partition count).

## 11. Reranker (`src/reranker.ts`)

| Class | Default endpoint / model |
|---|---|
| `OllamaReranker` | `http://localhost:11434`, `qwen2.5-coder:7b`, 30 s timeout |
| `CohereReranker` | Cohere API |
| `VoyageReranker` | Voyage API |
| `OpenAICompatibleReranker` | env-driven base URL |

`createReranker(provider)` returns `null` for `'none'`. Default branch
checks `CODE_SEARCH_RERANKER_BASE_URL` else `OllamaReranker`.

`parallelMap` helper bounds concurrency.

## 12. Query classifier (`src/query-classifier.ts`)

`classifyQuery(query)` → `{ type, weights, shouldUseTrigram, explanation }`.

| Type | Vector | BM25 | Graph |
|---|---|---|---|
| `identifier` | 0.2 | 0.6 | 0.2 |
| `path` | 0.1 | 0.7 | 0.2 |
| `error-code` | 0.1 | 0.7 | 0.2 |
| `natural-language` | 0.6 | 0.2 | 0.2 |
| `mixed` | 0.4 | 0.35 | 0.25 |

The retriever reads only `vector` and `bm25`; the `graph` column is unused.

Detection patterns: camelCase, snake_case, PascalCase, dotted paths,
file paths/extensions, hex codes, `ERR_*`, numeric error codes, HTTP
status, question words.

## 13. Query router (`src/query-router.ts`)

`createQueryRouter(project, embedder)` — embeds each `RepoProfile`'s
search-text representation, caches the result. `route(query)` embeds
the query, ranks repos by cosine similarity, decides `'all'` vs
`'filtered'` based on score distribution. The retriever consults it only
when `CODE_SEARCH_AUTO_ROUTE=1` — off by default, because filtering repos
by profile similarity before retrieval cost exact-symbol recall.

## 14. Hybrid retriever (`src/retriever.ts`)

```ts
new HybridRetriever(vectorStore, embedder, graphStore, config, reranker?, queryRouter?)
retriever.retrieve(query, { repos?, repoFilter?, maxChunks?, maxTokens?, mode? })
```

Supported modes: `'vector'` | `'bm25'` | `'vector+bm25'` |
`'vector+graph'` | `'vector+bm25+graph'` (default).

Repo scope: `repoFilter` / `repos`; with neither, the query router filters
repos only when `CODE_SEARCH_AUTO_ROUTE=1`.

Pipeline (4 phases):

1. **Phase 1** — in parallel: `vectorSearch(50)`, `fullTextSearch(50)`,
   and two literal tiers — `searchByEntitySubstring` /
   `searchByEntityName` (20) for a bare identifier, `phraseSearch` (20)
   for a multi-token query of ≥ 8 chars. Query embedding cached LRU-4096
   (a hit refreshes recency), 10 min TTL, keyed by the embedder's name /
   model / dimensions plus the query. `'vector'` / `'bm25'` modes return here (`'bm25'` puts the
   literal hits first).
2. **Phase 2** — weighted RRF (`k = CODE_SEARCH_RRF_K`, default 10):
   vector + BM25 with weights from `classifyQuery` (falls back to
   `config.hybridWeights`), literal tiers at weight 1. Then
   `boostExactSymbol` pins exact entityName matches first, exact-content
   duplicates are dropped, chunks are capped per file
   (`CODE_SEARCH_MAX_PER_FILE`, default 2), and the top 15 form the pool.
3. **Phase 3** — AST expansion (`+graph` modes), only when a reranker is
   configured or the pool can't fill `maxChunks`: pick 5 diversified seeds
   (one per file), take their one-hop neighbours in both directions
   (non-`contains` edges with confidence ≥ 0.7, at most 100 rows per seed
   via `neighborEdges`, module/package nodes dropped), fetch chunks via
   `getChunksByEntity`. Expanded chunks are
   appended after the pool.
4. **Phase 4** — Cross-encoder rerank over the pool + AST candidates
   when a reranker is configured. Reranker failure → fall back to RRF
   order.

Final selection via `packWithinBudget(chunks, maxTokens, maxChunks)`.

`graphContext` is always `''`.

## 15. AST graph builder (`src/ast-graph-builder.ts`)

6-phase build:

| Phase | What |
|---|---|
| 0 | Workspace package nodes |
| 1 | File walking + entity extraction (tree-sitter; regex when a grammar can't parse; `.tsx` uses the TSX grammar) |
| 2 | Import resolution (relative + module-path + workspace + named) |
| 3 | Type reference edges from entity bodies (tree-sitter: from the referencing entity; regex: first 30 lines of each entity) |
| 4 | Import-aware call disambiguation |
| 5 | Inheritance resolution |
| 6 | Package→file `contains` edges |

Every tree-sitter entity is a node (JS/TS top-level variables as type
`const`). A tree-sitter call or type reference starts at its containing
entity; one outside every entity (module-level code, e.g. inside a
`describe` callback) starts at the file. Calls, type references,
inheritance and named-import `uses` resolve only within a language family
(TS/TSX/JS share one) — a name in a Java file never binds to a Python
definition. A Go `pkg.Type` reference resolves only to the one `Type`
declared in a directory named `pkg`.

Per-edge `confidence` (0..1). The retriever's expansion and the
`trace_path` tool follow only non-`contains` edges with confidence ≥ 0.7 —
a flat filter, not a weighting.

`incrementalGraphUpdate(existingGraph, changedFiles, deletedFiles,
repoPath, opts)` — re-parses only changed files, drops nodes/edges
from deleted files, merges into the existing graph.

`generateGraphReport(repoName, graph)` — markdown quality report.

## 16. Project graph (`src/project-graph-builder-core.ts` + `project-graph-builder.ts`)

The merged system graph normally lives in `system_graph.sqlite`
(`src/graph-store.ts`): `createSystemGraphSqliteWriter` streams each
repo's nodes/edges plus the cross-repo edges as `buildKB` goes, and
`GraphStore` (`openSystemGraphStore` / `getGraphStore`) serves slice
queries to the retriever and the MCP graph tools. Tables: `nodes(key,
key_tail, repo, file, label, type, degree, attrs)` and `edges(source,
target, type, confidence, source_repo, target_repo, evidence, cross_repo)` —
`evidence` (the route / topic / table / package a cross-repo edge was
matched on) is NULL for AST edges; `cross_repo` is 1 on the cross-repo edges
(same-repo `workspace-dep` ones included), NULL on repo-graph edges;
`key_tail` is the key's text after its last `::` (indexed). Edges are also
indexed by `target_repo` (and, partially, by `cross_repo`) for the updater's
deletes. `nodes_fts` is a contentless FTS5 table with the
`trigram` tokenizer over `nodes.label` (rowid = `nodes.rowid`), filled in
one statement at finalize; a driver whose SQLite lacks FTS5 / trigram
(< 3.34) writes the file without it. `meta` holds `nodeCount` and
`schemaVersion` (1). Files written before any of these existed are still
read (`NULL AS evidence`; exact resolution by scan; fuzzy matching by a scan
up to its limit) until the next full rebuild — readers never alter the
schema.

A full rebuild (`createSystemGraphSqliteWriter`, or `writeSystemGraphSqlite`
from a `ProjectGraphBuilder`) writes `system_graph.sqlite.tmp` and, once
complete, renames it over the live file: a reader opening the path gets the
old graph or the new one, never a partial one. Before the rename the live
file's WAL is truncated; after it the old `-wal` / `-shm` are unlinked, so the
new file never inherits them. Open connections keep reading the old file, and
SQLite skips the checkpoint and sidecar delete when they close (the file has
moved). `openSystemGraphSqliteUpdater` instead updates the live file in one
write transaction (WAL readers see the old graph until it commits):
`removeRepos(changed ∪ removed)` (nodes, their `nodes_fts` rows, every edge
touching them) → `addRepoGraph` per changed or added repo → `replaceCrossRepoEdges(all)`
(drops every `cross_repo` edge and `external` node, inserts the new set) →
`finalize` (recounts degrees of the nodes whose edges changed, writes meta,
commits, checkpoints the WAL into the file). Writer and updater insert
through the same code, so an update leaves the same nodes, edges and degrees
as a full rebuild from the same inputs; only rowids (insertion order) differ.
It returns null — do a full rebuild — for a missing file, one not at the
current `schemaVersion`, or one without `nodes_fts` / `key_tail`. `buildKB`
still does full rebuilds.

Query semantics (both the SQLite store and the JSON fallback):
`resolveNodes` is exact by default — full key, `label`, or a `::name` key
suffix, case-sensitive and wildcard-free, matches in insertion order; on
SQLite every arm is an index lookup (primary key, `label`, `key_tail` —
a key ending in `::name` has the same tail as `::name`); `fuzzy` =
case-insensitive substring of symbol labels (`module` / `external` nodes
skipped) — on SQLite the candidates come from `nodes_fts` in rowid order
(with a repo, only between the repo's first node and its last symbol) and
are re-checked with the scan's `LIKE`, so `LIMIT` stops the read (a file
without the index, or a driver that can't read it, scans); a fuzzy term
under `FUZZY_MIN_CHARS` (3) characters matches exactly instead. At most
`limit` matches (default 5000).
`callers` / `dependencies` / `neighborsOf` / `neighborEdges` take an
edge-type filter (omitted = every type but `contains`); `callers` /
`dependencies` return `{ key, type }`. `neighborEdges(keys, direction,
types, limit)` is `neighborsOf` for a whole frontier — `[key, neighbour]`
pairs, one query per 400 keys, at most `limit` rows. `crossRepoEdges`
returns edges between repos plus same-repo `workspace-dep` edges.
`dependents` follows edges into the set and, for `SYMMETRIC_EDGE_TYPES`
(`event-schema`, `database`, `redis`, `s3`, `shared-type`,
`shared-constant`, `env-var`, `npm-dep` — one stored edge per pair, in
arbitrary order), edges out of it too, returned flipped so `source` is the
dependent; with `maxRows` it stops after that many edges (`truncated`).
`searchNodes` `name` is a case-insensitive
regex over symbol labels (a `regexp` SQL user function; JS filtering on a
driver without user functions); an invalid pattern throws. A name without
regex syntax (printable ASCII, 3+ characters) is a plain substring:
`nodes_fts` narrows the rows the regex checks.

`ProjectGraphBuilder` — `graphology` directed multi-graph, used by
`buildKB` only when no SQLite driver loads. Lazy-loads `graphology` +
`graphology-communities-louvain` (`ensureGraphology`).

Methods: `addRepoGraph(name, graphJson)` (namespaces nodes as
`<repo>::<id>`), `addCrossRepoEdges(edges)`, `detectCommunities()`
(Louvain), `exportJson()`, `exportForPrompt(maxChars)`, `getGraph()`.

`buildProjectGraph(project, opts)` — LLM-driven, run by the CLI `graph`
command: assembles factory.yaml + per-repo graph reports + cross-repo
edges → single LLM call → `ProjectGraph` written to `PROJECT_GRAPH.json` +
`PROJECT_SUMMARY.md` under the knowledge-base dir. Cross-repo edges (with
their evidence, first 30) come from the system graph store
(`storage.graph()` — `system_graph.sqlite`, or the JSON fallback).

`loadProjectGraph` / `loadProjectSummary` / `getProjectGraphStatus` /
`estimateProjectGraphCost` — read-side helpers.

## 17. Cross-repo + semantic edges

`detectCrossRepoEdges(repos, workspaceMaps?)`
(`src/cross-repo-detector.ts`) — two halves.
`extractCrossRepoSignals(repoPath, { ignorePatterns })` scans one repo's
tree (bounded by `walkFiles(root, match, maxFiles=5000)`, which works in
repo-relative paths) into a JSON-serializable `CrossRepoSignals` bundle
(`version` = `CROSS_REPO_SIGNALS_VERSION`; file paths repo-relative, so edge
endpoints share the code graph's file keys); `buildKB` runs it in the worker
and persists it as `<repo>/signals.json`. `correlateCrossRepoEdges(signals,
workspaceMaps)` runs the 14 join strategies over those bundles and emits
typed `CrossRepoEdge` rows, so partial cycles correlate stored signals
without re-scanning unchanged repos. Each strategy joins on the shared value
(package, type, env var, topic, route path, service, table, key prefix,
bucket, constant): symmetric ones index each value's holders as the repos are
visited and pair a repo with the earlier holders (`joinPairwise`, earlier repo
= source), directional ones index the clients by value and look each provided
value up once (`joinProviderConsumer`), compose / k8s refs resolve through a
repo-name map. Cost is O(signals + edges), not O(repos²); the edges themselves
are still pairwise when many repos share a value.

`detectSemanticEdges(...)` (`src/semantic-edge-detector.ts`) — LLM-inferred
edges between repos. Exported only; `buildKB` doesn't call it.

## 18. LLM-driven analysis

### 18.1 Repo profiler (`src/repo-profiler.ts`)

`profileProject(project, repos, opts)`:

1. For each repo: build a `RepoFingerprint` of signal-dense files
   (manifests, READMEs, entry points, top-level config) capped at
   `MAX_FINGERPRINT_CHARS = 6000`.
2. Skip if `fingerprintHash` matches existing `profile.json`.
3. Send to LLM with the `PROFILER_SYSTEM_PROMPT` — the configured model
   (`getLlmModel()`) unless `opts.model` names one. Concurrency capped at
   `MAX_CONCURRENT = 3`.
4. Parse JSON → `RepoProfile`. Write to `<basePath>/<repo>/profile.json`.

`loadProfile(project, repo)` / `loadAllProfiles(project)`.

### 18.2 Service mesh inferrer (`src/service-mesh-inferrer.ts`)

`inferServiceMesh(profiles, opts)`:

- **Phase A** — deterministic match: every `consumes` endpoint against
  every other repo's `exposes`. `normalizeIdentifier` (lowercase,
  collapse separators, strip version prefixes, normalize path params)
  enables fuzzy matching.
- **Phase B** — LLM gap-fill for orphan repos, with the same model choice
  as the profiler. An orphan is a repo no edge links to another repo:
  Phase A's, or the code-signal cross-repo edges the indexer passes as
  `knownEdges` (self-edges, e.g. a monorepo's workspace packages, don't
  count). Orphans go out 25 at a time from one domain, 4 calls at once, so
  every reply fits the 8k-token output limit. Each batch carries up to 40
  other repos of its domain and the 15 most-connected repos of other domains
  (shared auth, notifications, gateways), most-connected first. A reply cut
  off anyway keeps its complete edges and is logged. Each batch's complete
  answer is stored in `service_mesh_answers.json`, keyed by a hash of
  provider + model + prompt, so an unchanged batch is not asked again next
  run; a failed batch, a cut-off reply or one without a JSON array is, and
  only if every batch fails does Phase B report a failure. Edges come back
  in batch order, so equal inputs give equal edges.

Returns `CrossRepoEdge[]` to feed into `ProjectGraphBuilder`.

### 18.3 RAG evaluator (`src/rag-evaluator.ts`)

Generates answers from retrieved context + judges quality. Returns
`{ answer, scores: { correctness, completeness, groundedness,
hallucination_count?, similarity?, overall }, costs, durations }`.

### 18.4 LLM runner (`src/claude-runner.ts`)

**Deprecated re-export** of `@anvil/agent-core`'s
`single-shot.ts`. Re-exports `runLLM`, `runClaude`, `runGemini`,
`isLlmAvailable`, `getLlmModel`, `resetLlmConfig`, `LLMRunOptions`,
`ClaudeResult`.

## 19. Indexer (`src/indexer.ts`)

### 19.1 `KnowledgeIndexer.buildKB(project, repos, config, opts?)`

Steps:

1. Skip check against `index_meta.json`: HEAD sha (`getRepoSha`), for
   local checkouts the uncommitted working-tree state
   (`getWorkingTreeState`), and current stored artifacts (`graph.json`,
   `signals.json` at `CROSS_REPO_SIGNALS_VERSION`, `chunkIdVersion` =
   `CHUNK_ID_VERSION`). Repos the previous `index_stats.json` listed but the
   workspace no longer has are "removed" — a cycle with removals is never a
   no-op.
2. LLM repo profiling (skipped if `isLlmAvailable() === false`).
3. Chunk repos: incremental via `chunkChangedFiles` if `git diff`
   succeeds + non-fallback + non-empty; else `chunkRepo` (with the file
   cache, unless the repo's chunks use an older id scheme).
4. Write each re-chunked repo's `<repo>/chunks.ndjson` from its shard, plus
   (partial re-chunk) its previous chunks of unchanged files still in its
   `fileIndex`; streamed, deduped by chunk id only (`mergeShardsToChunks`).
   Skipped repos' files are untouched. A legacy project-wide `chunks.json`
   is split once (`splitLegacyChunks`). The repo change checks before step
   2 run concurrently (async git).
5. Workspace detection.
6. AST graphs: `incrementalGraphUpdate` if possible; else `buildAstGraph`.
   Write `<repo>/graph.json` + `GRAPH_REPORT.md`.
7. Cross-repo edges (14 strategies): `correlateCrossRepoEdges` over per-repo `signals.json` bundles persisted at index time (extracted in the worker while the tree exists).
8. LLM service mesh inference (skipped if `isLlmAvailable() === false`).
9. Persist the system graph: finalize the streamed `system_graph.sqlite`
   (built next to the live file and renamed over it; uploaded when the blob
   backend is remote). With no SQLite driver, the
   in-memory `ProjectGraphBuilder` runs Louvain and writes
   `system_graph_v2.json` instead.
10. Save `deleted_files.json` (changed + deleted files of previously indexed
    repos) and `embed_pending.json` (re-chunked + removed repos), each merged
    into a list not yet applied by an embed run.
11. Per-repo `index_meta.json` writes (complete `files`, `chunkIdVersion`;
    the previous `embeddingModel` / `embeddingDimensions` are kept), delete
    removed repos' `<repo>/` artifacts, write `index_stats.json`.

### 19.2 `KnowledgeIndexer.embedChunks(project, config, opts?)`

1. Read repos + totals from `index_stats.json`; open `VectorStore` at
   `<basePath>/lancedb` (`healCorrupt`). Scope = `embed_pending.json` repos
   (every repo when the list is absent or the table is empty).
2. Read `deleted_files.json` (deleted + changed files) →
   `getFileRowHashes` per repo: the stale rows' `(id, contentHash)`. Chunk
   ids are position-keyed, so a changed file's new chunks can take those
   ids; the diff below treats them as not embedded.
3. Snapshot the scope's chunk ids (minus stale ids); stream the scope's
   chunk files for new ids. A stale row whose id and text both come back is
   kept.
4. Plan the sweep: stale rows left (deleted by exact `(id, contentHash)`),
   scope rows whose ids their chunk files no longer list (none when a full
   pass finds no chunks), and removed repos' rows (by repo name). All are
   deleted after step 5, so their vectors can be reused.
5. Embed the new chunks: batches of `CODE_SEARCH_EMBEDDING_BATCH_SIZE`
   (10 for Ollama, else 128) with `CODE_SEARCH_EMBEDDING_CONCURRENCY`
   in flight (Ollama 1, else 8), streamed — no inter-batch delay; 429s
   back off inside the embedder. Each batch first looks up its texts'
   `contentHash` (BTREE) and reuses stored vectors; the first batch with
   hits embeds one of them and compares (cosine > 0.99), so vectors from a
   different provider / model / dimensions are never reused. A text the
   provider refuses as blocked content (the LiteLLM gateway's guardrails
   answer HTTP 500 "Content blocked: …", never retried) is isolated by
   halving the request and skipped with a log line; it is tried again when
   its repo next changes. More than max(50, 1% of the new chunks) blocked
   fails the run, as a provider-wide policy change. Calibration probes leave
   blocked texts out. Then the sweep.
6. `addChunks` the embedded rows in appends of 4,096 (one LanceDB commit
   each, so commits don't scale with chunks / batch size); then
   `ensureFtsIndex`, which builds the full-text index only when it is missing
   or under an older config's name.
7. Build missing scalar indexes, then `maintainVectorIndex` (build / due
   retrain / optimize; writes `vector_index.json`). An embed run with nothing
   new still runs this step and bumps the index generation.
8. Clear `deleted_files.json` (applied), then update each repo's
   `index_meta.json` (`embeddingProvider`, `embeddingModel`,
   `embeddingDimensions`, `lastIndexedAt`).

The returned stats report the cross-repo edge count from buildKB's
`index_stats.json`.

### 19.3 `indexProject` = `buildKB` + `embedChunks`.

### 19.4 Path-based facades

```
discoverRepos(directoryPath): { name, path, language }[]
  ├─ if existsSync(<dir>/.git): single repo
  └─ else: scan subdirs (skip dotfiles, node_modules, dist, .next, build,
                          __pycache__, .venv, vendor, target)

detectLanguage(repoPath):
  go.mod    → 'go'
  Cargo.toml → 'rust'
  pom.xml | build.gradle → 'java'
  composer.json → 'php'
  pyproject.toml | setup.py → 'python'
  package.json + tsconfig.json → 'typescript'
  package.json → 'javascript'
  else      → 'unknown'

buildKBFromPath / embedFromPath / indexFromPath
  └─ discoverRepos → KnowledgeIndexer.<method>
```

`getRetriever(project)` — load config → open store → build embedder +
reranker + graph store + queryRouter → return `HybridRetriever`.

## 20. File layout

```
packages/knowledge-core/
├── package.json
├── tsconfig.json
├── README.md
├── CLAUDE.md
├── ARCHITECTURE.md
├── FLOW.md
└── src/
    ├── index.ts                           ← public barrel
    ├── types.ts                           ← canonical interfaces
    ├── config.ts                          ← KnowledgeConfig + DEFAULT_CONFIG + paths
    ├── claude-runner.ts                   ← deprecated shim → @anvil/agent-core
    │
    ├── chunker.ts                         ← chunkRepo / chunkChangedFiles
    ├── chunks-io.ts                       ← NDJSON chunk shard writer / reader
    ├── file-walker.ts                     ← walkDir + langFromExt + import extraction
    ├── git-diff.ts                        ← getAllChanges + working-tree state
    ├── tree-sitter-parser.ts              ← WASM AST parsing
    ├── structural-hasher.ts               ← canonical hash (memory-core drift)
    ├── workspace-detector.ts              ← manifest registry
    │
    ├── ast-graph-builder.ts               ← per-repo 6-phase graph
    ├── cross-repo-detector.ts             ← 14 strategies
    ├── semantic-edge-detector.ts          ← LLM-inferred edges (not called by buildKB)
    ├── graph-store.ts                     ← system_graph.sqlite writer + GraphStore
    ├── graph-metrics.ts                   ← quality reports
    ├── graph-query.ts                     ← traversal helpers
    ├── project-graph-builder-core.ts      ← ProjectGraphBuilder class
    ├── project-graph-builder.ts           ← LLM-powered builder + re-export
    │
    ├── embedder.ts                        ← 6 providers + factory + auto
    ├── vector-store.ts                    ← LanceDB wrapper
    ├── vector-index-maintenance.ts        ← vector-index build / retrain / health
    ├── reranker.ts                        ← 4 providers + factory
    ├── query-classifier.ts                ← classifyQuery
    ├── query-router.ts                    ← QueryRouter
    ├── retriever.ts                       ← HybridRetriever (4-phase)
    ├── vector-recall.ts                   ← IVF recall@k vs flat-scan check
    ├── bm25-tokenizers.ts / query-expander.ts / rerank-cache.ts ← P6 primitives (not wired)
    │
    ├── repo-profiler.ts                   ← profileProject + caching
    ├── service-mesh-inferrer.ts           ← Phase A + Phase B
    ├── rag-evaluator.ts                   ← answer + judge
    │
    ├── indexer.ts                         ← KnowledgeIndexer + path facades
    ├── repo-pipeline.ts                   ← per-repo chunk + graph + signals (RepoIndexMeta)
    ├── index-pool.ts / index-worker.ts    ← worker-thread pool for repo pipelines
    ├── storage/                           ← ports + fs / mongo blob stores + resolveStorage
    │
    └── __tests__/                         ← node:test suites (see §22)
```

## 21. Runtime dependencies

From `package.json`:

- `@anvil/agent-core` — LLM runner shim (`claude-runner.ts`).
- `@lancedb/lancedb` (0.27.2) — vector store.
- `web-tree-sitter` (0.26.8) + `@vscode/tree-sitter-wasm` (0.3.1, grammars) — AST parsing.
- `better-sqlite3` (optional; `node:sqlite` fallback) — system graph store.
- `graphology` (0.26.0) + `-communities-louvain` (2.0.2) +
  `-metrics` (2.4.0) + `-types` (0.24.8) — graph algorithms.

No vendor LLM SDK directly — everything LLM-driven goes through the
agent-core shim.

## 22. Tests

`node --test` runs every compiled `dist/__tests__/*.test.js`. Indexing
integration suites drive the real `buildKB` + `embedChunks` over temp git
repos with an OpenAI-compatible embedding stub and a real LanceDB table
(`kb-fixture.ts`): `index-integrity`, `embed-incremental`,
`cross-repo-graph`, `retriever-config`. Parsing / graph: `tree-sitter-parse`,
`ast-graph`, `chunker-boundaries`, `cross-repo-detector`. Plus storage
ports, vector index / recall, retrieval fusion, config / env overrides and
query classification suites.
