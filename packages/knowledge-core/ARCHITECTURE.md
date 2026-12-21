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
        │ file-walker  │ │  builder     │ │ vector-    │ │ to agent-    │
        │ git-diff     │ │ project-     │ │  store     │ │ core)        │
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

Three more layers sit under and beside these: the storage ports
(`src/storage/`, §20), the search host (`src/search-host/`, §21) and the
optional side index (`src/side-index/`, §22).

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
interface ScoredChunk { chunk: CodeChunk; score: number; source: 'vector'|'bm25'|'graph'|'fused'|'exact'|'phrase' }
interface RetrievalResult { chunks: ScoredChunk[]; graphContext: string; totalTokens: number; query: string }
interface IndexStats { project, repos[], totalChunks, totalTokens, embeddingProvider, embeddingDimensions, crossRepoEdges, lastIndexed, indexDurationMs, vectorIndex? }
```

## 3. Config (`src/config.ts`)

```ts
interface KnowledgeConfig {
  embedding: { provider, model?, dimensions?, apiKey?, baseUrl?, headers?, ollamaHost?, apiKeyEnv? /* deprecated */ };
  chunking: { maxTokens, contextEnrichment, ignorePatterns? };
  retrieval: { maxChunks, maxTokens, hybridWeights, reranker };   // reranker: { provider, model?, apiKey?, baseUrl?, timeoutMs? } or a bare provider id
  autoIndex: boolean;
  storage?: KnowledgeStorageConfig;                               // see §20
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
`<anvilHome>/projects/<project>/factory.yaml` (or `project.yaml`) with a
minimal line-based parser (provider, model, dimensions, `max_tokens`,
`context_enrichment`, `auto_index`, reranker), falls back to `DEFAULT_CONFIG`,
then applies `applyEnvOverrides`. The overlay reads
`CODE_SEARCH_EMBEDDING_PROVIDER` / `_MODEL` / `_DIMENSIONS` / `_API_KEY` /
`_BASE_URL`, `CODE_SEARCH_OLLAMA_HOST` (or `OLLAMA_HOST`),
`CODE_SEARCH_RERANKER_PROVIDER` / `_MODEL` (or `RERANKER_MODEL`) /
`_API_KEY` / `_BASE_URL`, `CODE_SEARCH_RETRIEVAL_MAX_CHUNKS`,
`CODE_SEARCH_RETRIEVAL_MAX_TOKENS` and `CODE_SEARCH_AUTO_INDEX`.

Library code prefers the config struct over the process environment. The
provider classes still fall back to vendor variables (`MISTRAL_API_KEY`,
`OPENAI_API_KEY`, `VOYAGE_API_KEY`, `OLLAMA_HOST`, and the
`CODE_SEARCH_EMBEDDING_*` / `CODE_SEARCH_RERANKER_*` family) when the matching
config field is empty. Each such read prints a one-time `DEPRECATED` warning
on stderr, and the warning text says the reads will be removed in 1.0. The
code still performs them in this version.

## 4. Chunking + walking (`src/chunker.ts`, `src/file-walker.ts`)

### 4.1 `walkDir`

Recursive directory walker. `isSourceFile(name)`: `SOURCE_EXTENSIONS =
.ts, .tsx, .js, .jsx, .py, .go, .rs, .java, .php, .cs, .rb, .rake, .kt, .kts`
and the module variants `.mjs, .cjs, .mts, .cts` (parsed as JavaScript /
TypeScript), plus the infra
formats `.sh, .bash, .yaml, .yml, .tf, .hcl, .toml` (whole-file chunks), and
`SOURCE_FILENAMES = Dockerfile (+ Dockerfile.*), Makefile, Jenkinsfile`.
`SKIP_DIRS = node_modules, dist, build, .git, vendor, __pycache__, .next`,
plus any `chunking.ignorePatterns` segment (`isIgnoredPath`).

`SOURCE_SET_VERSION` (currently 3) is bumped whenever the set of indexable
files widens or narrows. A repo whose `index_meta.json` records another
`sourceSetVersion` (absent = 1) gets one full walk on its next update: the
git diff would never list an unedited file that just became indexable. The
walk keeps the content-hash cache, so unchanged files are neither re-chunked
nor re-embedded, and the repo's other chunks are carried forward.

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

`getCommittedChanges(repoPath, sinceCommit)` runs `git diff --name-status
<sinceCommit>..HEAD`; `getUncommittedChanges` combines staged, unstaged and
untracked files; `getAllChanges(repoPath, lastIndexedSha)` merges the two.
Each returns `GitDiff { added, modified, deleted, renamed, fallbackToFull }`.
`fallbackToFull = true` when the sha is empty or the git invocation fails.

`getChangedFilesList(diff)` = `[...added, ...modified]`. `getDeletedFilesList`
= `diff.deleted`.

Filtered to the walker's `isSourceFile`, so the incremental and full paths
agree on which files count.

Working tree state: `getWorkingTreeState` / `getWorkingTreeStateAsync` map every
file whose working-tree content differs from HEAD to a content hash (`deleted`
when gone). It is recorded per repo at index time (`index_meta.json`
`workingTree`). `sameWorkingTreeState` compares two states, and
`diffWorkingTreeStates` lists the paths to re-process when HEAD is unchanged
but the working tree moved: an edit already indexed is not re-chunked every
run, and one since reverted is re-chunked back to its committed content.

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

Consumed by `@esankhan3/anvil-memory-core`'s drift detector — same canonical form,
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
| `OpenAICompatibleEmbedder` | Custom OpenAI-compat | config / env-driven | config (default 1024) |

`createEmbeddingProvider({ provider, model?, dimensions?, apiKey?, baseUrl?,
headers?, ollamaHost? })` switches on provider (`codestral` / `mistral`,
`voyage`, `openai`, `ollama`, `gemini` / `gemini-oauth`,
`openai-compatible` / `custom`, `auto`). `'auto'` order:

1. `baseUrl` in config, or `CODE_SEARCH_EMBEDDING_BASE_URL` set → `OpenAICompatibleEmbedder`
2. Ollama running → `OllamaEmbedder`
3. `config.embedding.apiKey` or `MISTRAL_API_KEY` → `CodestralEmbedder`
4. `OPENAI_API_KEY` → `OpenAIEmbedder`
5. `VOYAGE_API_KEY` → `VoyageEmbedder`
6. `GOOGLE_API_KEY` / `GEMINI_API_KEY` → `GeminiOAuthEmbedder`
7. gemini CLI authenticated → `GeminiOAuthEmbedder`
8. throw

`batchEmbed(provider, texts, batchSize=50, delayMs=100)`.

Cloud calls go through one resilient fetch: a per-request timeout
(`CODE_SEARCH_EMBEDDING_TIMEOUT_MS`, default 60000), exponential backoff with
jitter on network errors and 5xx (`CODE_SEARCH_EMBEDDING_MAX_RETRIES`,
default 5), and a separate, larger budget for 429 that honours `Retry-After`
(`CODE_SEARCH_EMBEDDING_MAX_429_RETRIES`, default 30). A response whose body
says `Content blocked:` raises `EmbeddingContentBlockedError` and is never
retried. `embedSkippingBlocked(embedder, texts, onBlocked)` embeds a list and
returns `null` for each text the provider refuses on content grounds, by
halving the failing request until the refused text is alone; any other error
is thrown.

## 10. Vector store (`src/vector-store.ts`, `src/table-executor.ts`)

LanceDB-backed. Lazy `import('@lancedb/lancedb')` so a missing native
dep is a runtime error, not a load-time crash.

`new VectorStore(dbPath, storageOptions?, cacheBudget?, indexConfig?, { tableName? })`
opens `<dbPath>` (a directory or an `s3://` URI) and one table: `chunks` by
default, `chunks_side` for the side index (§22). `VectorStore.withExecutor(executor)`
builds a read-only store whose searches run through a `TableExecutor`
instead of an opened table: the search host client (§21) or the side index's
merging executor.

Every read is a `QuerySpec` (`src/table-executor.ts`), one of `vector`, `fts`,
`match`, `phrase` or `scan`, each with a `select` list and an optional `where`.
`buildQuery` turns a spec into the LanceDB query, so every executor runs the
same query: `LocalExecutor` on a table this process opened, `RemoteExecutor`
on the search host, `MergingExecutor` over the two tables of a side-index
snapshot. A `LocalExecutor` can force a distance type on its vector queries.

API (`VectorStorePort` plus the write-path extras):

| Method | Purpose |
|---|---|
| `init({ healCorrupt? })` | open the table (the write path drops a corrupt one and rebuilds); FTS is built on the write path only (`ensureFtsIndex`) |
| `upsertChunks(chunks)` | replace the rows with these ids, insert the rest |
| `addChunks(chunks, { skipIndex? })` | additive insert |
| `vectorSearch(embedding, { limit, filter, nprobes })` | k-NN by embedding |
| `fullTextSearch(queryText, limit, filter)` | LanceDB FTS BM25 |
| `searchByEntityName(names, limit, filter)` | exact `entityName` equality (BTREE) |
| `searchByEntitySubstring(query, limit, filter)` | partial identifier match on `entityName` |
| `phraseSearch(queryText, limit, filter)` | adjacent-phrase match over the code text |
| `getByIds(ids)` | direct lookup |
| `getChunksByEntity(lookups, filter?)` | `{ repoName, filePath, entityName }` triples |
| `fileChunkRanges(files)` | start / end line, entity name, parent and type of every chunk of exact `(repoName, filePath)` pairs |
| `getChunksByFile(repoName, filePath)` | all chunks for a file |
| `deleteChunksByIds(ids)` | targeted delete |
| `deleteFileChunks(project, repo, filePaths)` | bulk file-level delete |
| `deleteRepoRows(project, repoNames)` | delete every row of those repos |
| `getFileRowHashes(project, repo, filePaths)` | `(id, contentHash)` of those files' rows |
| `getVectorsByContentHash(hashes)` | a stored vector per content hash found (embedding reuse) |
| `deleteRows(rows)` | delete exact `(id, contentHash)` rows |
| `getChunkIds(project, repoNames?)` | for incremental embed planning |
| `getStats()` / `hasData()` | row count |
| `ensureScalarIndexes()` | build the scalar indexes (and add derived columns an older table lacks) |
| `ensureVectorIndex({ minRows, retrain })` | build the IVF vector index when absent (≥ `minRows`), or retrain it in place |
| `vectorIndexState()` | row count + the vector index's indexed / unindexed rows |
| `hasUnindexedRows()` | whether any index has appended rows it has not folded in |
| `optimizeIndexes({ cleanupOlderThan? })` | fold appended rows into every index, compact, prune old versions |
| `setCalibratedNprobes(n)` | the probe count readers use (see probes per query below) |

`getChunksByEntity`, `searchByEntityName`, `searchByEntitySubstring`,
`phraseSearch`, `fullTextSearch` and `vectorSearch` all take the same SQL
`filter`, which the retriever builds from its repo scope and `RetrieveOptions.filter`.

Scalar indexes: `repoName`, `project` and `language` (bitmap); `filePath`,
`entityName`, `id` and `contentHash` (BTREE). A build failure only means that
query scans instead.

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
  touched) or a query under 3 characters it scans with `ILIKE`, the slowest
  search tier.

`fullTextSearch` sums a match of the query on the first and of its
camelCase-split form on the second (words containing `_` stay off the split
query — the tokenizer already splits them on the original column). They run as
two searches whose top rows are merged by id (one boolean query over both
columns costs more than the pair). For a single identifier the split form must
match all its parts (`getUserById` reaches `getUserByIdOrThrow`, not every row
with a `get…` and an `…Id`). LanceDB's AND is not reliable on an index built
across several runs, so the store checks every part itself: a part a row holds
word for word counts, any other part is decided by a match of that part on the
candidate rows (so the index's stemming applies). When that drops rows from a
full page, the query is repeated with 4× the rows and cut to `limit`.
Multi-word queries match any. On a table with no `contentSplit_idx` it
searches the original column only.

The write path builds each index once; `optimize()` folds later appends in,
and until then they are still found by term search (not by phrase search). An
index name stands for its config: a config change ships with a new name, and
`ensureFtsIndex` builds the new index then drops the old. Before that it adds
any derived column an older writer's table lacks (`ensureColumns`: `contentHash`
and `contentSplit`, also run before the first add): the column is computed in
SQL from existing columns, so the migration writes only the new column's
files — no re-embedding, no row rewrite.

The vector index (IVF_FLAT, or IVF_PQ when `storage.vector.lancedb.index` is
set) is managed by `vector-index-maintenance.ts` on the write path. It is built
once the table reaches `minRows`, and `optimize()` folds appends into the
existing centroids. `optimize()` rewrites every index each call, and Lance
keeps old versions until they are pruned (versions older than
`CODE_SEARCH_LANCE_RETENTION_HOURS`, default 1, or an explicit
`cleanupOlderThan` cutoff), so a writer run that wrote, deleted and trained
nothing, and left no row unindexed (`hasUnindexedRows`), skips it. Each
optimize logs what it rewrote (`OptimizeStats`: files and bytes rewritten, total
bytes, vector index bytes). The writer counts rows written since the last
training and retrains in place (`createIndex(..., { replace: true })`) once
that reaches `trainedRows × CODE_SEARCH_VECTOR_RETRAIN_RATIO` (default 0.3; 0
disables), when the configured index type changes, or once for an index with no
training record. A retrain that started and never finished is not retried for
24 hours. Training + health are recorded in `vector_index.json`
(`VectorIndexHealth`).

Probes per query (`nprobes`) are calibrated per index, not fixed: partitions
grow as √rows, so a fixed count probes an ever smaller share, and short
queries (identifiers, a few words) embed away from code chunks — their nearest
centroids are often not where their nearest neighbours are, so probes fit to
chunk-like queries under-probe real ones. `maintainVectorIndex` calibrates
when the index was never calibrated, after each (re)training, when the
calibration method or probe-query set changed (`calibrationKey`), and once
rows written since the last calibration reach 10% of the table
(`optimize()` files new rows under the existing centroids, so rows unlike the
training data, e.g. new repos, spread over partitions their queries don't
probe; rewritten rows count too, and a failed attempt waits for the next 10%).
A growth calibration never lowers the count below the current one, since
partitions only gain rows and sampled probes come mostly from the repos a run
changed.

The probe queries are the real search queries in `calibration_queries.json`
(a JSON array of strings in the project's blob store), when present, else ~100
query-like texts the embed run samples (entity names, the names split into
words, comment lines). `calibrateNprobes` measures their mean recall@10 against
an exact scan (`bypassVectorIndex`, one query at a time so live searches keep
the disk) up a ladder of probe counts — 1, then ×√2 a step — and stops at the
knee: the fewest probes with recall ≥ 0.90 where doubling the probes adds less
than 2 points; else at the fewest reaching 0.95 (bisected within the last
step), which caps the count; else at every partition. Recall never falls as
probes rise, so nothing past one doubling above the answer is measured. The
record keeps the count, its reason (`knee`/`target`/`floor`/`max`), the curve
(recall and ms per query at each count measured) and the key; the log line shows
them, plus the recall at `CODE_SEARCH_VECTOR_NPROBES` when that pins the count.
Readers take the count from `vector_index.json` only when its key is of the
current method (`calibratedNprobes`); precedence: index config `nprobes` →
`CODE_SEARCH_VECTOR_NPROBES` → calibrated → 150 (LanceDB caps it at the
partition count).

Write-path helpers for the side index and the disk check: `rawTable()`,
`openTableAt(version)` (a handle fixed at one table version),
`createEmptyTable(schema)`, `dropTable()`, `datasetFiles()` and
`optimizeFootprint()` (index bytes the current version references plus an upper
bound of the data an optimize rewrites; null for a remote store).

## 11. Reranker (`src/reranker.ts`)

| Class (module-private) | Default endpoint / model |
|---|---|
| `OllamaReranker` | `http://localhost:11434`, `qwen2.5-coder:7b`, 30 s timeout |
| `CohereReranker` | Cohere API |
| `VoyageReranker` | Voyage API |
| `OpenAICompatibleReranker` | config `baseUrl` / `model` / `apiKey`, else `CODE_SEARCH_RERANKER_*`; 30 s timeout |

`createReranker(config)` takes a `RerankerProviderConfig` or a bare provider
id and returns `null` for `'none'`. An unknown provider id builds an
`OpenAICompatibleReranker` when `CODE_SEARCH_RERANKER_BASE_URL` is set, else an
`OllamaReranker`. The `Reranker` interface is
`rerank(query, documents, topN?) → [{ index, score }]`.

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
retriever.retrieve(query, { repos?, repoFilter?, maxChunks?, maxTokens?, mode?, filter? })   // RetrieveOptions
```

Supported modes: `'vector'` | `'bm25'` | `'vector+bm25'` |
`'vector+graph'` | `'vector+bm25+graph'` (default).

Repo scope: `repoFilter` / `repos`; with neither, the query router filters
repos only when `CODE_SEARCH_AUTO_ROUTE=1`. `filter` is an extra SQL
predicate, ANDed with the repo clause and passed to every store call, including
the graph-expansion lookups, so a caller can scope a search by language,
path or any chunk column.

With the side index on, the retriever reads one snapshot (`retriever.snapshot`:
its generation, the per-repo commits, and `rebind()`). If a search loses its
snapshot (`SnapshotGoneError`, the files of that generation were cleaned up),
`retrieve` rebinds to the current generation and runs the whole search again
once; a second loss throws `SearchUnavailableError`.

Pipeline (4 stages):

1. **Stage 1** — in parallel: `vectorSearch(50)`, `fullTextSearch(50)`,
   and two literal tiers — `searchByEntitySubstring` /
   `searchByEntityName` (20) for a bare identifier, `phraseSearch` (20)
   for a multi-token query of ≥ 8 chars. Query embedding cached LRU-4096
   (a hit refreshes recency), 10 min TTL, keyed by the embedder's name /
   model / dimensions plus the query. `'vector'` / `'bm25'` modes return here (`'bm25'` puts the
   literal hits first).
2. **Stage 2** — weighted RRF (`k = CODE_SEARCH_RRF_K`, default 10):
   vector + BM25 with weights from `classifyQuery` (falls back to
   `config.hybridWeights`), literal tiers at weight 1. Then
   `boostExactSymbol` pins exact entityName matches first, exact-content
   duplicates are dropped, chunks are capped per file
   (`CODE_SEARCH_MAX_PER_FILE`, default 2), and the top 15 form the pool.
3. **Stage 3** — AST expansion (`+graph` modes), only when a reranker is
   configured or the pool can't fill `maxChunks`: pick 5 diversified seeds
   (one per file), take their one-hop neighbours in both directions
   (non-`contains` edges with confidence ≥ 0.7, at most 100 rows per seed
   via `neighborEdges`, module/package nodes dropped), fetch chunks via
   `getChunksByEntity`. Expanded chunks are
   appended after the pool.
4. **Stage 4** — Cross-encoder rerank over the pool + AST candidates
   when a reranker is configured. Reranker failure → fall back to RRF
   order.

Final selection via `packWithinBudget(chunks, maxTokens, maxChunks)`.

`graphContext` is always `''`.

## 15. AST graph builder (`src/ast-graph-builder.ts`)

7-pass build (0–6):

| Pass | What |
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
`schemaVersion` (1). `repo_commits(repo, commit_sha)` holds the commit each
repo's graph was built from; every writer replaces it in the same transaction
(or file) as the graph, so it cannot disagree with the nodes
(`GraphStore.repoCommits(repos)`; the JSON fallback records none). Files
written before any of these existed are still read (`NULL AS evidence`; exact
resolution by scan; fuzzy matching by a scan up to its limit; no commits)
until the next full rebuild — readers never alter the schema.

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
`setRepoCommits` (replaces `repo_commits`, any time before `finalize`) →
`finalize` (recounts degrees of the nodes whose edges changed, writes meta,
commits, checkpoints the WAL into the file). Writer and updater insert
through the same code, so an update leaves the same nodes, edges and degrees
as a full rebuild from the same inputs; only rowids (insertion order) differ.
It returns null — do a full rebuild — for a missing file, one not at the
current `schemaVersion`, or one without `nodes_fts` / `key_tail`. `buildKB`
updates in place unless the run is forced; a forced run, a missing or
non-updatable file, or a failed update falls back to a full rebuild from the
stored per-repo `graph.json` files.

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

`buildProjectGraph(project, factoryYamlPath, opts?)` — LLM-driven, run by the
CLI `graph` command: assembles factory.yaml + per-repo graph reports +
cross-repo edges → single LLM call (one retry when the reply is not valid JSON)
→ `ProjectGraph` written to `PROJECT_GRAPH.json` + `PROJECT_SUMMARY.md` under
the knowledge-base dir. Cross-repo edges (with their evidence, first 30) come
from the system graph store (`storage.graph()` — `system_graph.sqlite`, or the
JSON fallback). `opts`: `provider`, `model`, `dryRun` (assemble the prompt,
make no call), `config`, `onProgress`. This module calls its own provider layer
instead of `runLLM`: with no `provider` it takes the first available of
`claude-cli`, `gemini-cli`, `anthropic` (`ANTHROPIC_API_KEY`), `openai`
(`OPENAI_API_KEY`), `gemini` (`GOOGLE_API_KEY` / `GEMINI_API_KEY`),
`openrouter` (`OPENROUTER_API_KEY`) and `opencode`.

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

`loadProfile(project, repo)` / `loadAllProfiles(project)` /
`loadProfilesByRepo(project)` (the same profiles as a `Map` keyed by the blob
folder, which is the repo's name in every tool).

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

**Deprecated re-export** of `@esankhan3/anvil-agent-core`'s
`single-shot.ts`. Re-exports `runLLM`, `runClaude`, `runGemini`,
`isLlmAvailable`, `getLlmModel`, `resetLlmConfig`, `LLMRunOptions`,
`ClaudeResult`.

## 19. Indexer (`src/indexer.ts`)

### 19.1 `KnowledgeIndexer.buildKB(project, repos, config, opts?)`

`opts`: `onProgress`, `onDetailedProgress`, `force`. A repo is
`{ name, path, language, cloneUrl? }`; with `cloneUrl` the repo is
shallow-cloned into `path` for the run and the clone deleted afterwards.

Steps:

1. Skip check against `index_meta.json`: HEAD sha (`getRepoShaAsync`, or
   `git ls-remote` for a `cloneUrl`, so an unchanged remote repo is never
   cloned), for local checkouts the uncommitted working-tree state
   (`getWorkingTreeStateAsync`), and current stored artifacts (`graph.json`,
   `signals.json` at `CROSS_REPO_SIGNALS_VERSION`, `chunkIdVersion` =
   `CHUNK_ID_VERSION`, `sourceSetVersion` = `SOURCE_SET_VERSION`). The checks run
   concurrently. The commit each repo was read at goes to `run_pins.json`
   (`{ startedAt, pins }`). Repos the previous `index_stats.json` listed but the
   workspace no longer has are "removed" — a cycle with removals is never a
   no-op.
2. LLM repo profiling (skipped if `isLlmAvailable() === false`).
3. Per-repo pipeline (`repo-pipeline.ts`, `processRepoPipeline`) in a worker
   pool of `resolveIndexConcurrency` lanes (default: the smaller of the available
   cores and the memory left after a 4 GiB reserve at 1 GiB a lane;
   `CODE_SEARCH_INDEX_CONCURRENCY` overrides it; never more lanes than repos):
   chunk (incremental via
   `chunkChangedFiles` if `git diff` succeeds, is non-fallback and non-empty
   and the repo's `sourceSetVersion` is current; else `chunkRepo` with the file
   cache, unless the repo's chunks use an older id scheme), detect the
   workspace, build the AST graph (`incrementalGraphUpdate` when possible, else
   `buildAstGraph`), write `<repo>/graph.json` + `GRAPH_REPORT.md`, and extract
   `<repo>/signals.json`. A worker failure runs that repo in the main thread.
4. Write each re-chunked repo's `<repo>/chunks.ndjson` from its shard, plus
   (partial re-chunk) its previous chunks of unchanged files still in its
   `fileIndex`; streamed, deduped by chunk id only (`mergeShardsToChunks`).
   Skipped repos' files are untouched. A legacy project-wide `chunks.json`
   is split once (`splitLegacyChunks`).
5. Cross-repo edges (14 strategies): `correlateCrossRepoEdges` over per-repo
   `signals.json` bundles persisted at index time (extracted in the worker while
   the tree exists).
6. LLM service mesh inference (skipped if `isLlmAvailable() === false`).
7. Persist the system graph with the commit each repo's graph is at
   (`repo_commits`: re-indexed repos at the commit this run chunked, skipped
   ones at the commit they were last indexed at). An existing current-schema
   `system_graph.sqlite` is updated in place
   (`openSystemGraphSqliteUpdater`); a forced run rebuilds it
   (`createSystemGraphSqliteWriter`, built next to the live file and renamed
   over it); a failed in-place update falls back to the rebuild. Uploaded when
   the blob backend is remote. With no SQLite driver, the in-memory
   `ProjectGraphBuilder` runs Louvain and writes `system_graph_v2.json` instead.
8. Save `deleted_files.json` (changed + deleted files of previously indexed
   repos) and `embed_pending.json` (re-chunked + removed repos), each merged
   into a list not yet applied by an embed run.
9. Per-repo `index_meta.json` writes (complete `files`, `chunkIdVersion`,
   `sourceSetVersion`, `workingTree`, `workspacePackages`; the previous
   `embeddingModel` / `embeddingDimensions` are kept), delete removed repos'
   `<repo>/` artifacts, write `index_stats.json` atomically. Without the side
   index, bump `index_generation`; with it, readers move only when the side run
   publishes.

### 19.2 `KnowledgeIndexer.embedChunks(project, config, opts?)`

With `CODE_SEARCH_SIDE_INDEX=1` this hands over to `runSideIndex` (§22), which
writes changed repos into a small side table instead of main. With the flag off
and a side-index manifest still present, `retireSideIndexIfPresent` first folds
the side table into main and removes the manifest, then the run below proceeds.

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
   provider refuses as blocked content (an HTTP error whose body says
   `Content blocked:`, never retried) is isolated by halving the request and
   skipped with a log line; it is tried again when its repo next changes. More
   than max(50, 1% of the new chunks) blocked fails the run, as a
   provider-wide policy change. Calibration probes leave blocked texts out.
   Then the sweep.
6. `addChunks` the embedded rows in appends of 4,096 (one LanceDB commit
   each, so commits don't scale with chunks / batch size); then
   `ensureFtsIndex`, which builds the full-text index only when it is missing
   or under an older config's name.
7. Build missing scalar indexes, then `maintainVectorIndex` (build / due
   retrain / optimize; writes `vector_index.json`). An embed run with nothing
   new still runs this step and bumps the index generation.
8. Clear `deleted_files.json` (applied), then update each repo's
   `index_meta.json` (`embeddingProvider`, `embeddingModel`,
   `embeddingDimensions`, `lastIndexedAt`) and the rollup's provider.
9. With `CODE_SEARCH_SWAP_WARMUP=1`, write the warm-up set (§21). Bump
   `index_generation`, and log one `index run …` summary line (duration, changed
   repos, rows written and deleted, whether an optimize ran, GB rewritten,
   generation bumps).

The returned stats report the cross-repo edge count from buildKB's
`index_stats.json`.

### 19.3 `indexProject` = `buildKB` + `embedChunks`.

### 19.4 Path-based facades

```
discoverRepos(directoryPath): { name, path, language }[]
  ├─ if existsSync(<dir>/.git): single repo
  └─ else: scan subdirs (skip dotfiles, node_modules, dist, .next, build,
                          __pycache__, .venv, vendor, target); a symlinked
                          entry is read through its real directory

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

indexFromRemotes(project, [{ name, cloneUrl }], { config, scratchDir? })
  └─ buildKB with cloneUrl repos (unchanged ones are skipped by ls-remote,
     changed ones are shallow-cloned into scratch, processed and discarded),
     then embedChunks
```

### 19.5 Retriever cache

`getRetriever(project, config?)` — load config → open store (bound to a
side-index snapshot when the flag is on) → build embedder + reranker + graph
store (+ query router when `CODE_SEARCH_AUTO_ROUTE=1`) → return
`HybridRetriever`. Building refuses to open if any repo's `index_meta.json`
records a different embedding provider, model or dimensions than the current
config resolves to (a vector-space mismatch).

Retrievers are cached per (project, embedding space, retrieval config). After
`CODE_SEARCH_RETRIEVER_TTL_MS` (default 30000; 0 = check never) a search reads
the index fingerprint (`indexFingerprint`: the `index_generation` blob, else
mtimes of the local files; `side:<generation>` with the side index) and, if it
moved, builds a replacement in the background while the current one keeps
serving. The replaced retriever is closed 30 s later. `refreshRetriever`
builds and swaps eagerly; `invalidateRetriever` drops cached retrievers and
graph stores.

`KnowledgeIndexer.getStats(project)` reads the `index_stats.json` rollup
(and `vector_index.json`), or walks the repos' `index_meta.json` files when
there is none.

## 20. Storage layer (`src/storage/`)

Consumers depend on three ports, not on `node:fs` or a vector library:
`VectorStorePort` (§10), `BlobStorePort` and `GraphStorePort` (= `GraphStore`,
§16). `resolveStorage(project, config?)` is the one place a backend is chosen;
it returns `{ basePath, vectors, blobs, graph() }`.

| Port | Default | Other |
|---|---|---|
| blobs | `FsBlobStore` at `getKnowledgeBasePath(project)` (`storage.blob.basePath` overrides) | `MongoBlobStore` (`storage.blob.backend: 'mongo'` with `{ uri, db, gridfsBucket? }`): small JSON / text blobs as documents in one collection, large and binary ones (chunk files, `system_graph.sqlite`) in GridFS; the `mongodb` driver is optional. `'s3'` throws "not implemented". |
| vectors | LanceDB at `<basePath>/lancedb` | `storage.vector.lancedb.uri` may be an `s3://` URI, with `s3: { endpoint, region, virtualHostedStyle, allowHttp }` mapped to LanceDB storage options (credentials come from the environment); `index` configures IVF_PQ. `'mongo'` throws. |
| graph | `system_graph.sqlite` (JSON fallback) | On a non-fs blob backend the SQLite file is a blob that `graph()` pulls into `storage.cache.dir/<project>` (else a temp dir) before opening. |

`storage.cache { dir, maxBytes, mode }` bounds LanceDB's in-memory session
cache (index and metadata caches, the latter capped at 25% of the budget or
1 GiB); mode `read-through` is treated as `ram`, `none` leaves LanceDB's
defaults. With `CODE_SEARCH_SEARCH_HOST_SOCKET` set, `vectors` reads through the
search host (§21) and opens no LanceDB itself.

`BlobStorePort`: `exists`, `getJson`, `putJson`, `getText`, `putText`,
`getBytes` / `putBytes` (binary; `toFile` materialises a blob locally),
`delete`, `deletePrefix`, `list`, and the streaming pair `putNdjson` /
`iterateNdjson` (no whole-file string). `FsBlobStore` adds
`getJsonNonBlocking` (async read, for serving processes) and `putJsonAtomic`
(write `<key>.tmp`, fsync, rename over the key, fsync the directory), which
`putJsonAtomically(blobs, key, value)` uses where available; the Mongo store
writes one document, which is atomic already.

Other helpers: `getBlobStore`, `getGraphStore` (one cached store per project;
callers must not close it), `invalidateGraphStores`, `findChunksInProject`,
`resolveVectorTarget`.

Blob keys, relative to the project directory (`<repo>` = a repo's name):

| Key | Content |
|---|---|
| `<repo>/index_meta.json` | last indexed sha, working tree, file index, versions, embedding space (`RepoIndexMeta`) |
| `<repo>/chunks.ndjson` | the repo's chunks, one per line |
| `<repo>/graph.json`, `<repo>/GRAPH_REPORT.md` | per-repo AST graph and its report |
| `<repo>/signals.json` | cross-repo signals bundle |
| `<repo>/profile.json` | `RepoProfile` |
| `index_stats.json` | rollup of repos and totals |
| `embed_pending.json` | repos to embed or remove since the last embed run (`{ all, repos, removed }`) |
| `deleted_files.json` | changed and deleted files awaiting their row wipe |
| `run_pins.json` | the commit each repo was read at by the last buildKB |
| `index_generation` | change signal for readers (`{ generation, updatedAt }`) |
| `vector_index.json` | vector-index training and health record |
| `calibration_queries.json` | optional input: real queries to calibrate probes on |
| `warmup_set.json` | the swap warm-up specs (§21) |
| `service_mesh_answers.json` | cached service-mesh LLM answers |
| `profile_embeddings.json` | cached profile embeddings of the query router |
| `system_graph.sqlite` / `system_graph_v2.json` | merged graph (SQLite, or the JSON fallback) |
| `PROJECT_GRAPH.json`, `PROJECT_SUMMARY.md` | LLM project graph and its summary |
| `chunks.json` | legacy project-wide chunk file, split once by buildKB |
| `side_manifest.json`, `side_manifest.json.tmp`, `side_fold_attempt.json`, `side_fold_skip.json` | side index state (§22) |

## 21. Search host (`src/search-host/`, `src/warmup-set.ts`)

One process can run every LanceDB read for the processes on a Unix socket, so
one session cache serves them all. `startSearchHost({ socketPath, config?,
maxQueries?, maxVectorQueries?, pollMs?, swapWarmup?, previousSnapshotMs?, log? })`
listens on the socket (mode 0600); a process with
`CODE_SEARCH_SEARCH_HOST_SOCKET` set reads through it (`RemoteExecutor`, §10)
and opens no table. The host holds no search logic: it decodes a `QuerySpec`,
runs `buildQuery`, and returns Arrow IPC bytes.

- Wire protocol (`protocol.ts`): one frame per request or reply,
  `u32 frameLen | u32 headerLen | header JSON | body`, at most 64 MiB. Ops:
  `run`, `listIndices`, `countRows`, `stats`, `snapshot`. A request header is
  `{ id, op, project?, spec?, snapshot? }`; the body is the query vector as raw
  Float32 bytes.
- Client (`client.ts`): one persistent connection per process, requests
  multiplexed by id, 30 s reply timeout. A connection lost mid-request is
  retried once after reconnecting; connecting waits up to 10 s, then fails with
  `SearchUnavailableError` ("search temporarily unavailable"). There is no
  local fallback, so memory does not multiply when the host is down.
- Limits: at most 32 queries at once (`maxQueries`) and 8 vector queries
  (`maxVectorQueries`); more wait in a queue. `stats()` reports memory, cache
  size, queue wait and query time percentiles, and the open tables.
- Freshness: a table opens on first use and moves to the writer's latest
  version only when the project's index generation changes (polled every 30 s,
  `pollMs`) or on `refresh()`. Queries already running finish on the snapshot
  they started on.
- Side index on with a published manifest: the host keeps a map generation →
  snapshot (both tables pinned, read through the merging executor, §22) holding
  the current snapshot and the previous one. A request that names a generation
  reads that snapshot, or gets `snapshot-gone` (`SnapshotGoneError`, retryable
  by rebinding the reader). The previous snapshot is dropped once no request
  uses it and 120 s have passed since the swap (`previousSnapshotMs`), or a
  newer swap happened. The `snapshot` op returns the current generation, the
  per-repo commits and the vector-index record.

Swap warm-up. Before the host moves a table to a new version it can warm the
new one, so readers do not get cold caches. Off unless
`CODE_SEARCH_SWAP_WARMUP=1`; a new side-index generation that follows a fold-in
(and the first snapshot a starting host opens) is always warmed.
1. Page cache: the files modified since the last swap are read in 1 MiB blocks,
   vector index files first, then other index files, then data, up to
   min(25% of RAM, 16 GiB) and 60 s.
2. Query rounds from the stored warm-up set: 2 queries at a time, 40 per round,
   up to `CODE_SEARCH_SWAP_WARMUP_SECONDS` (default 180) and 600 queries. A
   reference round on the current handle sets the target; warming stops when two
   rounds in a row are steady (every kind's p50 ≤ 1.2× the reference, slowest
   query ≤ 2× the reference p95), at the time budget, or at the query cap. A
   fold-in generation that stops on the budget gets up to two more budgets.
   Live queries keep running on the current handle throughout, and a warm-up
   error is logged and the swap goes ahead.

The warm-up set (`warmup_set.json`, written at the end of an index run when
`CODE_SEARCH_SWAP_WARMUP=1`): 400 specs sampled from the index's own chunks,
never from user queries or `calibration_queries.json` — 200 vector, 50 vector
scoped to a repo, 100 term (`match` on `entityName`), 50 phrase. Vector entries
carry the sampled chunk's stored vector, so warming makes no embedding call.
The set is kept while its seed, embedding model, dimensions and the index
training time are unchanged.

## 22. Side index (`src/side-index/`)

Off by default; `CODE_SEARCH_SIDE_INDEX=1` turns it on. Writing into the big
`chunks` table means every optimize rewrites all of its indexes. With the side
index, a run writes changed repos' chunks into a small second table,
`chunks_side`, and removes their old rows from `chunks` as deletions (Lance
deletion vectors) without rewriting main's indexes. Once a day, in a window, a
fold-in moves the side rows into main and optimizes it. Readers see the two
tables as one.

### 22.1 Manifest (`manifest.ts`)

`side_manifest.json` is the single commit point. It pins one version of each
table (`main`, `side`: version and Lance's commit time, plus live and deleted row
counts for main), a `generation` (+1 per publish, the readers' fingerprint),
`foldEpoch` and `lastFoldAt`, the per-repo `commits` the rows were built from, a
copy of the `vector_index.json` record, `blocked` chunk ids per repo, the
versions of the manifests it replaced (`prev`, `recent`), prune-debt fields
(`mainPruneAfter`, `mainPruneVersion`, `mainPruneVersionTime`), `quarantine`, and
`restored`. A reader opens `chunks` and `chunks_side` at exactly the pinned
versions; versions written after the manifest (a run in progress, or one that
crashed) are never read. The manifest is written atomically (temp file, fsync,
rename on fs; one document elsewhere).

### 22.2 Read path (`snapshot.ts`, `merging-executor.ts`, `bm25-merge.ts`)

`openSnapshot` opens both tables at the pinned versions and wraps them in a
`MergingExecutor`. `VectorStore` and the retriever send the same specs as with
one table; each spec runs on both tables and the results merge per kind:

| Spec kind | Merge |
|---|---|
| `vector` | union by `_distance` ascending (ties: main before side, then id). The side has no vector index and is searched flat with main's distance type; main gets `refineFactor` 1 when it is IVF_PQ and the spec sets none. |
| `fts` / `match` / `phrase` | union by `_score` descending. On the default-analyzer columns (`contextualizedContent`, `contentSplit`), when the side has hits, both tables' rows are scored again with the statistics of main plus side (N, document frequency, average length), so fresh code ranks as it will after the fold-in; the side is read at 4× the limit for this. If the statistics fail, the plain merge stands, with one warning per snapshot. |
| `scan` | main rows, then side rows |

The result is cut to the spec's limit. A pinned version whose files are gone
raises `SnapshotGoneError`; the reader rebinds and searches again (§14).
`bindReader` gives the retriever a read-only `VectorStore` bound to the current
snapshot: the host's current generation in host mode, else the manifest's
tables opened locally. With no manifest yet, readers read the latest `chunks`
as with the flag off. `currentSnapshot` returns the generation, commits and
vector-index record.

### 22.3 Write path (`side-run.ts`)

`runSideIndex` replaces the body of `embedChunks` (§19.2):

1. **Bootstrap or roll back.** With no manifest: if main has no rows, embed
   every repo into main first; then ensure main's indexes, create an empty
   side table with main's schema and the same non-vector indexes, and build
   the first manifest from main as it is (this run publishes it with its own
   changes). A repo is recorded in `commits` only if its
   rows in main match its chunk file by `(id, contentHash)` fingerprint; the
   others, and repos main holds that are no longer indexed, are fixed by this
   run's diff. With a manifest: `rollbackToManifest` restores both tables to the
   pinned versions (checkout + restore) and removes a leftover temp manifest, so
   writes start from exactly what readers see.
2. **Fold-in** when due (§22.4).
3. **Scope.** Repos whose indexed commit differs from the manifest's, repos in
   `embed_pending.json`, repos indexed but absent from the manifest, and repos
   in the manifest that buildKB removed. It refuses to run when `index_stats.json`
   is missing, unreadable, or lists no repos while the manifest holds some, so a
   bad rollup cannot make every repo look removed. With an empty scope and no
   fold-in the run publishes nothing.
4. **Diff** (`applySideDiff`). Per scope repo, the desired rows come from its
   chunk file; each is keyed by id with a digest (`digest.ts`: sha-256 over every
   column a reader returns). If main holds exactly the desired rows of an id and
   the side holds none, nothing changes. Otherwise main's rows of that id are
   deleted (`id IN (…)` in batches of 1000; a removed repo by `repoName`), the
   side's stale rows are deleted by `(id, contentHash)` (batches of 200), and the
   rows still missing are embedded and added to the side in appends of 4096. A
   vector found under the same content hash in a pinned table is reused, once
   the first reuse is confirmed to be in the provider's current space; blocked
   texts are skipped, with the same cap as §19.2, and recorded in `blocked`.
   The side's full-text and scalar indexes are then updated with an optimize
   that prunes nothing.
5. **Verify** (`verify.ts`) before publishing: for each scope repo the
   `(id, digest)` multiset in the new versions equals the plan, and no id is live
   in both tables; the side holds every non-vector index of main, and no index of
   the side (or of main, after a fold-in) leaves rows unindexed; after a fold-in,
   every other repo's `(id, contentHash)` fingerprint is unchanged.
6. **Quarantine** (`quarantine.ts`). A difference that belongs to one repo holds
   that repo at its last published rows and commit: the tables are restored, the
   run is redone without it and checked again, and every other repo publishes.
   A run may newly quarantine at most max(5, 2% of the repos it changes); more,
   or any difference no repo owns, fails the whole run and rolls back. A
   quarantined repo that verifies in a later run is released. The block lives in
   the manifest and in the status block.
7. **Publish.** Write the manifest, bump `index_generation`, set
   `embed_pending.json` to `{ all: true }` and clear `deleted_files.json` (so an
   older image's first run does a full diff pass), record the embedding space on
   the repos written, then prune old table versions: always the side, and main
   when no fold-in ran and its prune debt is due.

Version cleanup keeps every version a reader can still hold: those of the
published manifest, of `prev`, and of `recent` for 1 h plus the measured duration
of the run that replaced them. `cleanupCutoff` is the oldest of those versions'
times and now minus `CODE_SEARCH_LANCE_RETENTION_HOURS`, less 1 h and the
measured duration, taken before any prune starts. An optimize with a cutoff that
takes over 30 minutes logs a warning, as Lance then prunes later than asked.

### 22.4 Fold-in (`fold-in.ts`, `triggers.ts`, `window.ts`, `disk-budget.ts`)

Windows are `HH:MM-HH:MM` in UTC, may cross midnight; an empty setting means no
window. `decideFold(manifest, now)` returns `{ fold, heavy, reason }`:

- `window`: inside the fold window, no fold-in yet this window, side not empty.
- `deletions`: inside the window, no fold-in yet this window, and main's deleted
  rows reach 5% of its live rows.
- `size`: the side holds at least `CODE_SEARCH_SIDE_MAX_ROWS` rows (default
  10000) — in or outside the window, unless `CODE_SEARCH_FOLD_SIZE_TRIGGER=0`,
  which limits it to the window.
- `heavy` is true inside the heavy window (`CODE_SEARCH_FOLD_HEAVY_WINDOW`,
  default the fold window).

A fold-in copies the side rows into main, then runs `maintainVectorIndex` on it:
one optimize that folds the rows into every index and prunes, and, only when
`heavy`, a retrain or nprobes calibration that is due. A retrain or calibration
that comes due outside the heavy window is deferred (`retrainDeferredSince`,
`calibrationDeferredSince` in the record) and the counters keep growing;
calibration is skipped when `CODE_SEARCH_VECTOR_NPROBES` pins the probe count. A
heavy fold-in that crashed leaves `side_fold_attempt.json` and backs the retrain
off for 24 hours. The side table is then cleared (a new, empty version) and the
manifest published with the fold epoch +1.

Disk budget: an optimize writes a full copy of every index and rewrites the
small fragments before its prune frees anything. A fold-in starts only when free
space on main's filesystem is at least
`(CODE_SEARCH_FOLD_DISK_FACTOR (default 2) × index bytes + small-fragment bytes) × 1.1`;
a main prune needs one copy instead of two. Short of it, the step is skipped,
recorded in `side_fold_skip.json`, and logged as a warning once per episode: the
side keeps growing and readers keep serving main plus side, which is correct,
only slower. Not measurable (a remote store, no table): the step runs.

After a fold-in, main's pre-fold versions stay protected for 1 h plus the
measured duration (`mainPruneAfter`). The first run in the fold window past that
time prunes main (a full optimize, within the disk budget) and clears the debt.

### 22.5 Scheduler and status (`triggers.ts`, `quarantine.ts`)

`sideIndexFoldDue(project)` tells a scheduler to start a run even when nothing
changed: a fold-in is due, main's prune debt is payable, or the flag is on and
no manifest exists yet. `sideIndexStatus(project)` returns the block an admin
status endpoint shows: generation, fold epoch, row counts, windows and whether
now is inside them, the next window, why a fold-in is due, deferred retrain and
calibration, the last disk skip, and the quarantined repos with how long each
has been stale. `sideQuarantine(project)` lists the quarantined repos.

### 22.6 Turning it off

With the flag off and a manifest present, `retireSideIndexIfPresent` rolls back
unpublished writes, folds the side into main (a normal fold-in, never heavy),
checks that no repo's rows changed, deletes the manifest, and drops
`chunks_side`; the flag-off path then continues on a main that holds
everything. With no manifest it is one existence check.

### 22.7 Settings

| Variable | Default | Meaning |
|---|---|---|
| `CODE_SEARCH_SIDE_INDEX` | off | `1` enables the side index |
| `CODE_SEARCH_FOLD_WINDOW` | `21:00-01:00` | daily UTC window for fold-ins; empty = none |
| `CODE_SEARCH_FOLD_HEAVY_WINDOW` | the fold window | window in which a due retrain or calibration may run |
| `CODE_SEARCH_SIDE_MAX_ROWS` | `10000` | side rows that make a fold-in due |
| `CODE_SEARCH_FOLD_SIZE_TRIGGER` | on | `0` limits the size trigger to the window |
| `CODE_SEARCH_FOLD_DISK_FACTOR` | `2` | index copies of free disk a fold-in needs |
| `CODE_SEARCH_LANCE_RETENTION_HOURS` | `1` | minimum age before old table versions are pruned |
| `CODE_SEARCH_SEARCH_HOST_SOCKET` | unset | read through the search host at this socket |
| `CODE_SEARCH_SWAP_WARMUP`, `_SECONDS` | off, `180` | warm a new version before the host swaps (§21) |

`SIDE_TEST_MUTANT` and the crash-point hook (`setSideIndexCrashHook`) are test
seams and inert otherwise.

## 23. File layout

```
packages/knowledge-core/
├── package.json
├── tsconfig.json
├── README.md
├── CLAUDE.md
├── ARCHITECTURE.md
├── FLOW.md
├── CHANGELOG.md
└── src/
    ├── index.ts                           ← public barrel
    ├── types.ts                           ← canonical interfaces
    ├── config.ts                          ← KnowledgeConfig + DEFAULT_CONFIG + paths
    ├── claude-runner.ts                   ← deprecated shim → @esankhan3/anvil-agent-core
    │
    ├── chunker.ts                         ← chunkRepo / chunkChangedFiles
    ├── chunks-io.ts                       ← NDJSON chunk shard writer / reader
    ├── file-walker.ts                     ← walkDir + SOURCE_SET_VERSION + langFromExt + import extraction
    ├── git-diff.ts                        ← getAllChanges + working-tree state
    ├── memory-trace.ts                    ← per-step time + memory log line
    ├── tree-sitter-parser.ts              ← WASM AST parsing
    ├── structural-hasher.ts               ← canonical hash (memory-core drift)
    ├── workspace-detector.ts              ← manifest registry
    │
    ├── ast-graph-builder.ts               ← per-repo 7-pass graph
    ├── cross-repo-detector.ts             ← 14 strategies
    ├── semantic-edge-detector.ts          ← LLM-inferred edges (not called by buildKB)
    ├── graph-store.ts                     ← system_graph.sqlite writer / updater + GraphStore (repo_commits)
    ├── graph-metrics.ts                   ← quality reports
    ├── graph-query.ts                     ← traversal helpers
    ├── project-graph-builder-core.ts      ← ProjectGraphBuilder class
    ├── project-graph-builder.ts           ← LLM-powered builder + re-export
    │
    ├── embedder.ts                        ← 6 providers + factory + auto
    ├── vector-store.ts                    ← LanceDB wrapper (main and side table)
    ├── table-executor.ts                  ← QuerySpec + local executor, Arrow IPC helpers
    ├── vector-index-maintenance.ts        ← vector-index build / retrain / health
    ├── reranker.ts                        ← 4 providers + factory
    ├── query-classifier.ts                ← classifyQuery
    ├── query-router.ts                    ← QueryRouter
    ├── retriever.ts                       ← HybridRetriever (4-stage)
    ├── vector-recall.ts                   ← IVF recall@k vs flat-scan check
    ├── bm25-tokenizers.ts / query-expander.ts / rerank-cache.ts ← exported helpers the retriever does not use
    │
    ├── repo-profiler.ts                   ← profileProject + caching
    ├── service-mesh-inferrer.ts           ← Phase A + Phase B
    ├── rag-evaluator.ts                   ← answer + judge
    │
    ├── indexer.ts                         ← KnowledgeIndexer + path facades
    ├── repo-pipeline.ts                   ← per-repo chunk + graph + signals (RepoIndexMeta)
    ├── repo-chunks.ts                     ← per-repo chunk files, embed_pending, legacy split
    ├── index-pool.ts / index-worker.ts    ← worker-thread pool for repo pipelines
    ├── warmup-set.ts                      ← swap warm-up set + page-cache read
    ├── storage/                           ← ports + fs / mongo blob stores + resolveStorage
    ├── search-host/                       ← protocol, client, server (§21)
    ├── side-index/                        ← manifest, side-run, fold-in, triggers, window,
    │                                         quarantine, rollback, verify, snapshot, merging-executor,
    │                                         bm25-merge, disk-budget, digest (§22)
    │
    └── __tests__/                         ← node:test suites (see §25)
```

## 24. Runtime dependencies

From `package.json`:

- `@esankhan3/anvil-agent-core` — LLM runner shim (`claude-runner.ts`).
- `@lancedb/lancedb` (0.27.2) + `apache-arrow` (17.0.0) — vector store and its Arrow results.
- `web-tree-sitter` (0.26.8) + `@vscode/tree-sitter-wasm` (0.3.1, grammars) — AST parsing.
- `better-sqlite3` (optional; `node:sqlite` fallback) — system graph store.
- `mongodb` (optional) — the Mongo blob backend.
- `graphology` (0.26.0) + `-communities-louvain` (2.0.2) +
  `-metrics` (2.4.0) + `-types` (0.24.8) — graph algorithms.

No vendor LLM SDK directly. Profiling, service mesh inference and RAG evaluation
go through the agent-core shim; `buildProjectGraph` makes its own HTTP or CLI
calls (§16).

## 25. Tests

`node --test` runs every compiled `dist/__tests__/*.test.js`. Indexing
integration suites drive the real `buildKB` + `embedChunks` over temp git
repos with an OpenAI-compatible embedding stub and a real LanceDB table
(`kb-fixture.ts`): `index-integrity`, `embed-incremental`,
`cross-repo-graph`, `retriever-config`. Parsing / graph: `tree-sitter-parse`,
`ast-graph`, `chunker-boundaries`, `cross-repo-detector`. Plus storage
ports, vector index / recall, retrieval fusion, config / env overrides and
query classification suites. The side index has its own suites (`side-index-*`:
read path, write path, fold-in and disk budget, quarantine, BM25 merge,
concurrency, crash-point property test, flag-off equivalence), and the search
host has `search-host` and `warm-swap`.
