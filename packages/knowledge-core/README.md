# @esankhan3/anvil-knowledge-core

**Your codebase, retrievable.**

The retrieval engine behind `@esankhan3/code-search-mcp` and the Anvil CLI.
It turns a folder of git repositories into a searchable knowledge base:
AST-level chunks, a vector and keyword index, a per-repo code graph, and a
cross-repository system graph. Then it answers queries with hybrid retrieval.

Node.js 20 or newer. ESM only.

```ts
import {
  indexFromPath,
  getRetriever,
  loadKnowledgeConfig,
} from '@esankhan3/anvil-knowledge-core';

// A fully resolved KnowledgeConfig: the project's YAML
// (~/.anvil/projects/<project>/factory.yaml or project.yaml), overlaid by
// CODE_SEARCH_* env vars. Or build one by hand.
const config = loadKnowledgeConfig('acme');

// Index once; later runs touch only what changed.
await indexFromPath('acme', '/path/to/workspace', { config });

// Retrieve: vector + BM25 + graph expansion + optional rerank.
// Pass the same config so the query embedder matches the index.
const retriever = await getRetriever('acme', config);
const result = await retriever.retrieve('where do we validate booking seat tiers?');

console.log(result.chunks.length, 'chunks'); // ranked, deduplicated
console.log(result.graphContext);            // related symbols
console.log(result.totalTokens);
```

---

## Main APIs

| Area | Exports |
|---|---|
| Index | `indexFromPath(project, dir, { config, force, onProgress })`, `indexFromRemotes`, `buildKBFromPath` (chunks and graphs, no embedding), `embedFromPath` (embedding only), `KnowledgeIndexer`, `discoverRepos` |
| Retrieve | `getRetriever(project, config)`, `refreshRetriever`, `invalidateRetriever`, `HybridRetriever.retrieve(query, { repos, repoFilter, maxChunks, maxTokens, mode, filter })` |
| Config | `loadKnowledgeConfig`, `applyEnvOverrides`, `getKnowledgeBasePath`, `DEFAULT_CONFIG` |
| Storage | `resolveStorage`, `getBlobStore`, `getGraphStore`, `findChunksInProject`, the `BlobStorePort` / `VectorStorePort` / `GraphStorePort` interfaces |
| Embedding and reranking | `createEmbeddingProvider`, `createReranker`, `batchEmbed` |
| Parsing | `parseFile`, `parseFiles`, `supportedLanguages`, `chunkRepo`, `walkDir`, `SOURCE_EXTENSIONS`, `SOURCE_SET_VERSION` |
| Cross-repo | `detectCrossRepoEdges`, `correlateCrossRepoEdges`, `extractCrossRepoSignals` |
| LLM enrichment | `profileProject`, `loadProfile`, `loadAllProfiles`, `inferServiceMesh`, `buildProjectGraph`, `loadProjectGraph` |
| Vector index | `readVectorIndexHealth`, `maintainVectorIndex` |
| Side index | `sideIndexOn`, `sideIndexStatus`, `sideIndexFoldDue`, `sideQuarantine`, `readSideManifest`, `decideFold`, `foldWindows` |
| Search host | `startSearchHost`, `searchHostClient`, `SearchUnavailableError`, `SnapshotGoneError` |

---

## Indexing pipeline

`indexFromPath` runs two stages: build the knowledge base, then embed.

**1. Build (no embedding).** For each repo:

1. *Change check.* Compare `git rev-parse HEAD` (and, for a local checkout,
   uncommitted edits) with the commit recorded in the repo's `index_meta.json`.
   An unchanged repo is skipped and served from its stored artifacts. Checks
   run concurrently. The run records the commit it read for each repo in
   `run_pins.json`.
2. *Walk and chunk.* Only changed files (by git diff) are re-chunked, in a
   worker pool of `CODE_SEARCH_INDEX_CONCURRENCY` repos (default: cores,
   capped by memory). tree-sitter (WASM) parses TypeScript, TSX, JavaScript,
   Python, Go, Rust, Java, PHP, C#, Ruby and Kotlin into function, class and
   method chunks;
   other indexable files fall back to regex boundaries or whole-file chunks.
   Each chunk carries a context prefix (file path, module, imports).
3. *Graphs and signals.* A per-repo AST graph (calls, imports, type
   references, inheritance, contains) and a per-repo bundle of cross-repo
   signals are written.
4. *Profile and service mesh (optional).* With an LLM configured, each repo is
   profiled from fingerprint files into a typed `RepoProfile` (cached by
   fingerprint hash), and the service mesh is inferred from exposed and
   consumed endpoints, with an LLM filling gaps for orphan repos. Without an
   LLM these steps are skipped.
5. *Cross-repo correlation.* The stored signals of all repos, fresh and
   unchanged alike, are joined by 14 strategies into the system graph:
   shared npm packages and workspace deps, shared types, env vars, event and
   Kafka topics, HTTP routes, gRPC services, database tables, Redis keys, S3
   buckets, OpenAPI contracts, docker-compose links, Kubernetes service
   references and shared constants.

**2. Embed.** Chunk ids are diffed against the vector table, and only new or
changed chunks are embedded. A chunk whose text is already stored (same
content hash) reuses its vector. Chunks the embedding provider refuses are
recorded and skipped; a run fails only when more than 1% of its new chunks
(at least 50) are refused. After
embedding, the full-text and scalar indexes are updated and the vector index
is maintained (below).

**One full walk when the set of indexable files changes.** `index_meta.json`
records `sourceSetVersion`. When it differs from `SOURCE_SET_VERSION` in the
running code (an index written by an older release has none, which counts as
1), the repo gets one full walk on its next update, because the git diff
never lists an unedited file that just became indexable. A content-hash cache
keeps unchanged files from being re-chunked or re-embedded.

### File types indexed

| Group | Extensions and names |
|---|---|
| Code | `.ts` `.tsx` `.js` `.jsx` `.py` `.go` `.rs` `.java` `.php` |
| ES and CommonJS module variants | `.mjs` `.cjs` `.mts` `.cts` (indexed as JavaScript and TypeScript) |
| Infrastructure and config | `.sh` `.bash` `.yaml` `.yml` `.tf` `.hcl` `.toml`, and files named `Dockerfile`, `Dockerfile.*`, `Makefile`, `Jenkinsfile` |

The infrastructure and config files are chunked as whole-file module chunks.
`node_modules`, `dist`, `build`, `vendor`, `.next`, `__pycache__` and `.git`
are never walked, plus `chunking.ignorePatterns` from the config.

---

## Retrieval

`HybridRetriever.retrieve` runs the query classifier (identifier, path, error
text or natural language) to pick weights, then:

1. **Vector and BM25 in parallel**, with a symbol tier (exact names and
   trigram substrings) and a phrase tier. BM25 is per-language and splits
   compound identifiers.
2. **Reciprocal rank fusion** (rank constant `CODE_SEARCH_RRF_K`, default 10)
   with at most `CODE_SEARCH_MAX_PER_FILE` chunks per file (default 2).
3. **Graph expansion**: callers, callees and type references of the top hits.
4. **Optional cross-encoder rerank.**

`mode` is `vector`, `bm25`, `vector+bm25`, `vector+graph` or
`vector+bm25+graph` (the default). `repos` and `repoFilter` scope the search,
and `filter` is a SQL predicate ANDed with them. A query router can pre-select
repos from their profiles; it is off unless `CODE_SEARCH_AUTO_ROUTE=1`.

`getRetriever` caches one retriever per project and embedding space, and
re-checks the on-disk index every `CODE_SEARCH_RETRIEVER_TTL_MS` (default
30,000; `0` disables) so a read-only process notices a new index.

**Vector-space safety.** `getRetriever` reads each repo's `index_meta.json`
and throws if the recorded embedding provider, model or dimensions differ
from the current config. A config drift is an error, never garbage results.

### Embedders and rerankers

| | Providers |
|---|---|
| Embed (`embedding.provider`) | `mistral` (alias `codestral`), `voyage`, `openai`, `ollama`, `gemini-oauth` (alias `gemini`; refreshes expired tokens), `openai-compatible` (alias `custom`), and `auto` |
| Rerank (`retrieval.reranker.provider`) | `ollama` (default, model `qwen2.5-coder:7b`), `cohere`, `voyage`, `openai-compatible`, or `none` |

`auto` picks, in order: an explicit base URL (OpenAI-compatible), a running
Ollama, a Mistral key, an OpenAI key, a Voyage key, a Google or Gemini key or
a logged-in Gemini CLI. Embedding requests time out and retry with backoff
(`CODE_SEARCH_EMBEDDING_TIMEOUT_MS`, `_MAX_RETRIES`, `_MAX_429_RETRIES`).

---

## Vector index maintenance

The vector table is searched flat below 10,000 rows. Above that, the writer
builds an IVF index (IVF_FLAT, or IVF_PQ when `storage.vector.lancedb.index`
is configured, as for S3 deployments) and records its health in
`vector_index.json`:

- **Retrain** in place once rows written since the last training reach
  `trainedRows x CODE_SEARCH_VECTOR_RETRAIN_RATIO` (default 0.3; `0`
  disables). A retrain that started and never finished is not retried for 24
  hours.
- **Calibrate** the probes per query (`nprobes`) against an exact scan on
  probe queries: the fewest probes that reach recall@10 of 0.95, or the knee
  of the curve if it is reached first. `CODE_SEARCH_VECTOR_NPROBES` overrides
  the calibrated value.
- Old table versions are pruned after `CODE_SEARCH_LANCE_RETENTION_HOURS`
  (default 1).

`readVectorIndexHealth` returns this record.

---

## Side index

With `CODE_SEARCH_SIDE_INDEX=1` an index run does not rewrite the main vector
table. It writes the changed repos' chunks into a small second table
(`chunks_side`) and marks their old rows in the main table (`chunks`) as
deleted. A reader opens both tables pinned at the versions named by one
manifest, `side_manifest.json`, and merges the results. The manifest is
published atomically after the new rows are read back and checked, so a
search never sees a repo's old and new rows together, never sees a partial
write, and a crashed run leaves the published snapshot unchanged (the next run
rolls the unpublished writes back).

- **Merge.** Vector results merge by distance; text results are scored again
  with the BM25 statistics of main and side together, so fresh code is not
  ranked low for coming from a small table.
- **Fold-in.** The side rows move into main, and main's indexes are rebuilt,
  when due: inside the daily window (`CODE_SEARCH_FOLD_WINDOW`, default
  `21:00-01:00` UTC) when the side holds rows or deleted rows reach 5% of
  main; or when the side reaches `CODE_SEARCH_SIDE_MAX_ROWS` (default 10,000).
  Retrain and recalibration run only inside the heavy window
  (`CODE_SEARCH_FOLD_HEAVY_WINDOW`, default: the fold window). A fold-in
  needs free disk of about `CODE_SEARCH_FOLD_DISK_FACTOR` (default 2) copies
  of the live index; short of it the fold-in is skipped and recorded.
- **Quarantine.** A repo whose rows fail the pre-publish check stays at its
  last published rows and commit; the other repos publish. Up to
  `max(5, 2% of changed repos)` newly failing repos are quarantined per run;
  beyond that the run fails as a whole. A later run that verifies the repo
  releases it. `sideQuarantine` and `sideIndexStatus` report them.
- **Rollback and cleanup.** Unpublished table versions are rolled back at the
  start of the next run. Versions a manifest no longer pins are pruned after
  an hour plus the measured duration of the run that replaced them.
- **Turning it off** folds the side into main, verifies every repo, and
  removes the manifest and side table.
- With the flag off and no manifest, none of this runs.

`sideIndexFoldDue(project, config)` tells a scheduler whether a run should
start even with no change; `sideIndexStatus(project, config)` returns the
status block (generation, row counts, windows, why a fold-in is due, last
skipped step, quarantined repos).

---

## Search host

`startSearchHost({ socketPath, config, maxQueries, maxVectorQueries })` runs
every LanceDB read for the processes that connect to its Unix socket, so one
cache serves them all (defaults: 32 searches at once, 8 of them vector
searches). Clients connect with `searchHostClient(socketPath)`; setting
`CODE_SEARCH_SEARCH_HOST_SOCKET` makes `resolveStorage` route a project's
vector reads through it. The host:

- moves a table to the writer's latest version when the index generation
  changes (polled every 30 s) or on `refresh()`;
- with the side index on, holds snapshots by generation (the current one and
  the previous one, kept 120 s after a swap), and answers a request for a
  dropped generation with `snapshot-gone`, on which the reader rebinds and
  repeats the whole search once;
- with `CODE_SEARCH_SWAP_WARMUP=1` runs a stored sample of queries
  (`warmup_set.json`, sampled from the index's own chunks, no embedding calls)
  on a new version before switching to it. A fold-in generation is always
  warmed. The budget is `CODE_SEARCH_SWAP_WARMUP_SECONDS` (default 180);
- reports `stats()`: in-flight and queued queries, latency percentiles, cache
  size, memory.

---

## Storage layout

```
<dataDir>/<project>/            # CODE_SEARCH_DATA_DIR, else ~/.anvil/knowledge-base
  index_stats.json              # rollup: repos, chunk counts, embedder, last indexed
  index_generation              # bumped after each run; readers poll it
  run_pins.json                 # the commit each repo was read at by the last run
  vector_index.json             # IVF training and calibration record
  calibration_queries.json      # probe queries for nprobes calibration
  embed_pending.json            # repos built but not yet embedded
  deleted_files.json            # files to remove from the vector table
  system_graph.sqlite           # system graph (nodes, edges, repo_commits)
  PROJECT_GRAPH.json            # LLM project graph (when built)
  PROJECT_SUMMARY.md            # its readable summary
  lancedb/                      # vector table(s): chunks, and chunks_side with the side index
  side_manifest.json            # side index only: the published snapshot
  side_fold_attempt.json        # side index only: a fold-in in progress or crashed
  side_fold_skip.json           # side index only: last step the disk budget skipped
  warmup_set.json               # swap warm-up queries (when warm-up is on)
  <repo>/
    chunks.ndjson               # the repo's chunks
    index_meta.json             # lastIndexedSha, file hashes, chunkIdVersion, sourceSetVersion, embedder
    signals.json                # cross-repo signals
    graph.json                  # per-repo AST graph
    GRAPH_REPORT.md             # graph quality report
    profile.json                # cached RepoProfile (with an LLM)
```

Blobs (the JSON, NDJSON and Markdown files) are on the local filesystem by
default, or in MongoDB (`storage.blob.backend: mongo`). Vectors are in local
LanceDB, or an `s3://` URI for S3 and MinIO. The system graph is SQLite.
Everything is inspectable on disk in the default layout.

---

## Configuration

`KnowledgeConfig` is the single contract: `embedding`, `chunking`
(`maxTokens` default 500, `contextEnrichment`, `ignorePatterns`),
`retrieval` (`maxChunks` default 8, `maxTokens` default 12,000, `hybridWeights`,
`reranker`), `autoIndex` and an optional `storage` block.
`loadKnowledgeConfig(project)` reads the project YAML and applies these
`CODE_SEARCH_*` overrides:

| Variable | Sets |
|---|---|
| `EMBEDDING_PROVIDER`, `_MODEL`, `_DIMENSIONS`, `_API_KEY`, `_BASE_URL` | `embedding` |
| `OLLAMA_HOST` | `embedding.ollamaHost` |
| `RERANKER_PROVIDER`, `_MODEL`, `_API_KEY`, `_BASE_URL` | `retrieval.reranker` |
| `RETRIEVAL_MAX_CHUNKS`, `RETRIEVAL_MAX_TOKENS` | `retrieval` |
| `AUTO_INDEX` | `autoIndex` |

The library also reads, directly: `CODE_SEARCH_DATA_DIR` (where the knowledge base lives),
`CODE_SEARCH_INDEX_CONCURRENCY`,
`CODE_SEARCH_EMBEDDING_BATCH_SIZE` / `_CONCURRENCY` / `_TIMEOUT_MS` /
`_MAX_RETRIES` / `_MAX_429_RETRIES`, `CODE_SEARCH_VECTOR_NPROBES`,
`CODE_SEARCH_VECTOR_RETRAIN_RATIO`, `CODE_SEARCH_LANCE_RETENTION_HOURS`,
`CODE_SEARCH_RETRIEVER_TTL_MS`, `CODE_SEARCH_AUTO_ROUTE`, `CODE_SEARCH_RRF_K`,
`CODE_SEARCH_MAX_PER_FILE`, `CODE_SEARCH_MAX_COMMUNITY_NODES` (skip community
detection above this many graph nodes; default 200,000), the side-index and
search-host variables above (`CODE_SEARCH_SIDE_INDEX`, `_FOLD_*`,
`_SIDE_MAX_ROWS`, `_SWAP_WARMUP*`), and `ANVIL_HOME` (default `~/.anvil`).

LLM calls (profiles, service mesh, project graph, RAG evaluation) go through
`@esankhan3/anvil-agent-core`, which reads `ANVIL_LLM_MODE` (`cli`, `api` or
`none`; with none set it uses an API key if present, else a `claude` binary,
else disabled) and the related `ANVIL_LLM_*` names, with `CODE_SEARCH_LLM_*`
accepted as aliases.

Provider classes still read vendor variables (`MISTRAL_API_KEY`,
`OPENAI_API_KEY`, `VOYAGE_API_KEY`, `COHERE_API_KEY`, `OLLAMA_HOST`) when no
explicit credential is given in the config. Each first read prints a one-time
deprecation warning to stderr. Pass credentials through the config instead.

---

## Upgrading to 1.0.0

1.0.0 is the first stable release, and it ships with the side index, the
search host's snapshot protocol, and the wider set of indexed files.

**Behaviour changes**

- **One full walk per repo on the first run.** `.mjs`, `.cjs`, `.mts` and
  `.cts` files are now indexed, so `SOURCE_SET_VERSION` is 2. Every repo
  indexed by an older release gets one full walk on its next update. Unchanged
  files are not re-chunked or re-embedded.
- **Side index is opt-in.** Nothing changes until `CODE_SEARCH_SIDE_INDEX=1`
  is set.
- **Graph commits.** The system graph file gains a `repo_commits` table (the
  commit each repo's graph was built from), written in the same transaction as
  the graph. Older files are read fine and have no commits.
- **Retriever cache.** `getRetriever` re-checks the on-disk index every 30 s
  by default (`CODE_SEARCH_RETRIEVER_TTL_MS`).

**API changes for code that implements the ports or calls the retriever**

- `VectorStorePort.fileChunkRanges(files)` is a new required method.
- `VectorStorePort.getChunksByEntity` takes an optional SQL `filter`, and
  `optimizeIndexes` an optional `{ cleanupOlderThan }`.
- The graph store gains `repoCommits(repos)`, and the graph writers
  `setRepoCommits(commits)`; `writeSystemGraphSqlite` takes an optional
  `commits` map.
- `HybridRetriever.retrieve` accepts `filter` (a SQL predicate) and, with the
  side index on, rebinds and repeats once when a pinned snapshot is gone.
  `RetrieveOptions` and `RetrieverSnapshot` are exported.
- The search-host protocol adds an optional `snapshot` request field, a
  `snapshot` op and the `snapshot-gone` error. They are used only with the
  side index on.
- `loadProfilesByRepo` is new (profiles keyed by the repo's folder name).
- New exports: the `side-index/*` entry points listed above, `FileChunkRange`,
  `SnapshotGoneError`.

**Deprecation still in effect.** The embedder and reranker classes still fall
back to vendor environment variables, with a one-time stderr warning. The
warning text says these reads will go away in 1.0, but 1.0.0 keeps them; pass
`apiKey`, `baseUrl` and `ollamaHost` in the config.

---

Part of [Anvil](../../), the AI development pipeline. See
[ARCHITECTURE.md](./ARCHITECTURE.md) and [FLOW.md](./FLOW.md) for internals.
