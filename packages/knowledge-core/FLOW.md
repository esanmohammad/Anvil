# `@esankhan3/anvil-knowledge-core` — Flows

Sequence-style descriptions of the core paths through the package. Every
arrow + box maps to actual symbols in `src/`. See `ARCHITECTURE.md` for
the static module map.

## 1. Index a directory — `indexFromPath(project, dir, opts)`

```
indexFromPath(project, dir, opts)              ← src/indexer.ts
  │
  └─ buildKBFromPath(project, dir, opts)
        ├─ repos = discoverRepos(dir)
        │     ├─ existsSync(<dir>/.git)? → single repo
        │     └─ else scan subdirs (skip node_modules, dist, .git, …)
        │           include only those with .git inside
        │     └─ detectLanguage(repo) per entry
        │
        └─ indexer.buildKB(project, repos, opts.config ?? loadKnowledgeConfig(project), opts)
              │
              ▼ (9 steps below)

embedFromPath(project, opts)
  └─ indexer.embedChunks(project, opts.config ?? loadKnowledgeConfig(project), opts)
        │
        ▼ (described in §3 below)
```

## 2. `KnowledgeIndexer.buildKB(...)` — 9 steps

```
buildKB(project, repos, config, opts):
  │
  ├─ basePath = getKnowledgeBasePath(project)
  │     └─ CODE_SEARCH_DATA_DIR > ANVIL_HOME/knowledge-base > ~/.anvil/...
  │
  ├─ Step 1 — SHA + working-tree skip check (all repos concurrently)
  │     for repo in repos:
  │       sha = getRepoShaAsync(repo.path)         ← git rev-parse HEAD (ls-remote for cloneUrl)
  │       meta = readRepoIndexMeta(<basePath>/<repo>/index_meta.json)
  │       tree = getWorkingTreeStateAsync(repo.path)  ← uncommitted edits (local checkouts)
  │       if !force && meta.lastIndexedSha === sha && tree === meta.workingTree
  │          && graph.json exists && signals.json.version === CROSS_REPO_SIGNALS_VERSION
  │          && meta.chunkIdVersion === CHUNK_ID_VERSION
  │          && (meta.sourceSetVersion ?? 1) === SOURCE_SET_VERSION: skip
  │       else add to reposToIndex   (a repo behind only on SOURCE_SET_VERSION is
  │                                   logged: one full walk for newly indexable files)
  │     write run_pins.json { startedAt, pins: repo → sha read }
  │     removedRepos = index_stats.json repos − current repos
  │     nothing to index && no removedRepos → return (no-op)
  │
  ├─ Step 2 — LLM repo profiling (skipped if !isLlmAvailable())
  │     profileProject(project, repos, { force, onProgress })
  │           │
  │           └─ for each repo (concurrency 3):
  │               fingerprint = read signal-dense files (≤ 6000 chars)
  │               if profile.json fingerprintHash matches → skip
  │               runLLM(prompt, PROFILER_SYSTEM_PROMPT)  ← agent-core shim
  │               write <basePath>/<repo>/profile.json
  │
  ├─ Step 3 — Per-repo pipeline (repo-pipeline.ts:processRepoPipeline)
  │     in a worker pool of resolveIndexConcurrency(jobs) lanes (CODE_SEARCH_INDEX_CONCURRENCY
  │     overrides; a failed worker runs that repo in the main thread). With cloneUrl:
  │     git clone --depth=1 → process → delete the clone. Each repo:
  │       diff = !meta?.lastIndexedSha ? null
  │              : HEAD === meta.lastIndexedSha
  │                ? diffWorkingTreeStates(meta.workingTree, tree)   ← edits since last index
  │                : getAllChanges(repo.path, meta.lastIndexedSha)   ← + indexed edits no longer dirty
  │       sourceSetChanged = meta && (meta.sourceSetVersion ?? 1) !== SOURCE_SET_VERSION
  │       useIncremental = !sourceSetChanged && diff && !diff.fallbackToFull
  │                        && (added+modified+deleted) > 0
  │       (meta on another CHUNK_ID_VERSION → treated as absent: full re-chunk)
  │       workspaceMap = detectWorkspace(repo.path)
  │       chunk to <repo>/chunks.shard.ndjson (local scratch, streamed):
  │         useIncremental
  │           ? chunkChangedFiles(repo, name, project, cfg, diff, write, meta.files)
  │           : chunkRepo(repo, name, project, cfg, meta?.files, write)
  │               └─ boundaries: tree-sitter definitions (regex fallback), each
  │                  pulled up over its leading comments / decorators; unchanged
  │                  files (content hash) are skipped, so the shard is partial
  │       fileIndex = every file the repo has (incremental: cached − diffed + re-chunked)
  │       graph = incrementalGraphUpdate(existing graph.json, changed, deleted, …)  if useIncremental
  │               else buildAstGraph(repo.path, { workspaceMap, ignorePatterns })
  │                 └─ 7 passes: ws nodes, entity extraction (tree-sitter, regex
  │                    fallback), import resolution, type refs, call disambiguation,
  │                    inheritance, contains — names resolve within a language family
  │       write graph.json + GRAPH_REPORT.md
  │       write <repo>/signals.json = extractCrossRepoSignals(repo.path, { ignorePatterns })
  │     As each repo finishes, the main thread streams its graph into the system
  │     graph (updater or writer addRepoGraph — nodes namespaced <repo>::<id>).
  │     Skipped repos are served from their stored graph.json (rebuild) or are
  │     already in the file (in-place update).
  │
  ├─ Step 4 — Per-repo chunk files (streamed), re-chunked repos only
  │     mergeShardsToChunks([shard], carryForward) → <basePath>/<repo>/chunks.ndjson
  │           ├─ the fresh shard first, then (partial re-chunk) the repo's previous
  │           │  file filtered to unchanged files still in its fileIndex
  │           └─ one chunk per id (no cross-file / cross-repo dedup)
  │     a legacy project-wide chunks.json is split once (splitLegacyChunks)
  │
  ├─ Step 5 — Cross-repo edges (when repos.length > 1 or workspaces present)
  │     edges = correlateCrossRepoEdges(<repo>/signals.json for every repo, workspaceMaps)
  │           └─ 14 strategies (npm/workspace deps, shared types, env vars, shared
  │              events/topics, HTTP routes, gRPC services, DB schemas, Redis keys,
  │              S3 buckets, OpenAPI contracts, docker-compose + k8s refs → `http`,
  │              shared constants)
  │
  ├─ Step 6 — LLM service mesh (skipped if !isLlmAvailable())
  │     profiles = loadAllProfiles(project)
  │     meshEdges = await inferServiceMesh(profiles, { knownEdges: edges, blobs })   ← see §6
  │
  ├─ Step 7 — Persist the system graph
  │     graphCommits = repo → sha (re-indexed: the commit chunked; skipped: last indexed)
  │     existing current-schema system_graph.sqlite and !force:
  │       updater: removeRepos(changed ∪ removed) → addRepoGraph per repo
  │                → replaceCrossRepoEdges(all) → setRepoCommits → finalize
  │     else (forced, no file, or the update failed):
  │       writer: addRepoGraph (stored graph.json of skipped repos) → addCrossRepoEdges
  │               → setRepoCommits → finalize   ← renamed over the live file
  │     upload system_graph.sqlite when the blob backend is remote
  │     (no SQLite driver: an in-memory ProjectGraphBuilder collects the graph
  │      instead, runs Louvain, and writes system_graph_v2.json)
  │
  ├─ Step 8 — Save pending lists
  │     write <basePath>/deleted_files.json   ← changed + deleted files of previously
  │                                             indexed repos, merged into a list not yet applied
  │     write <basePath>/embed_pending.json   ← re-chunked + removed repos, merged likewise
  │
  └─ Step 9 — Per-repo metadata
        for repo in reposToIndex:
          write <basePath>/<repo>/index_meta.json {
            lastIndexedSha, workingTree, lastIndexedAt, chunkCount, files: fileIndex,
            chunkIdVersion, sourceSetVersion: SOURCE_SET_VERSION, workspacePackages,
            embeddingProvider: 'pending',
            embeddingModel / embeddingDimensions: kept from the previous meta
          }
        for repo in removedRepos: delete <basePath>/<repo>/
        write index_stats.json { repos, totalChunks, crossRepoEdges, … }   ← atomically
        bump index_generation unless CODE_SEARCH_SIDE_INDEX=1

returns BuildKBResult { project, repos, totalChunks, totalTokens,
                        crossRepoEdges, durationMs, chunksPath }
```

## 3. `KnowledgeIndexer.embedChunks(...)` — incremental embedding

```
embedChunks(project, config, opts):
  │
  ├─ CODE_SEARCH_SIDE_INDEX=1 → runSideIndex(...)   ← see §13; the rest of this section is the flag-off path
  ├─ flag off but side_manifest.json exists → retireSideIndexIfPresent (fold the side into main,
  │  delete the manifest, drop chunks_side), then continue
  │
  ├─ repos + totals + crossRepoEdges = index_stats.json        ← written by buildKB
  ├─ store = storage.vectors; await init({ healCorrupt: true })
  ├─ scope = embed_pending.json repos (all repos when the list is absent or the
  │  table is empty); removed = its removed repos
  │
  ├─ Plan stale rows (ids are position-keyed — a changed file's new chunks
  │  can take its old rows' ids):
  │     deletedFiles = read(<basePath>/deleted_files.json) || []
  │     staleRows = store.getFileRowHashes(project, repo, files)   ← (id, contentHash)
  │
  ├─ existingIds = await store.getChunkIds(project, scope) − stale ids
  ├─ stream the scope's chunk files: listedIds, newChunkCount
  │     (a stale row whose id + contentHash come back is kept, not re-embedded)
  ├─ orphanIds = existingIds − listedIds                 ← none if a full pass finds no chunks
  │  sweep() = store.deleteRows(stale rows left) + store.deleteChunksByIds(orphanIds)
  │          + store.deleteRepoRows(removed)
  │
  ├─ if newChunkCount === 0 && deletedFiles.length === 0:
  │      sweep()
  │      ensureFtsIndex + ensureScalarIndexes + maintainVectorIndex(rowsWritten 0)
  │      write warm-up set (CODE_SEARCH_SWAP_WARMUP=1); bump index_generation; return stats
  │
  ├─ embedder = createEmbeddingProvider(config.embedding)
  │     'auto' resolution:
  │       baseUrl in config | CODE_SEARCH_EMBEDDING_BASE_URL → OpenAICompatibleEmbedder
  │       Ollama running                 → OllamaEmbedder
  │       config apiKey | MISTRAL_API_KEY → CodestralEmbedder
  │       OPENAI_API_KEY                 → OpenAIEmbedder
  │       VOYAGE_API_KEY                 → VoyageEmbedder
  │       GOOGLE_API_KEY|GEMINI_API_KEY  → GeminiOAuthEmbedder
  │       gemini CLI authenticated       → GeminiOAuthEmbedder
  │       else throw
  │
  ├─ batchSize   = CODE_SEARCH_EMBEDDING_BATCH_SIZE  ?? (ollama ? 10 : 128)
  │  concurrency = ollama ? 1 : CODE_SEARCH_EMBEDDING_CONCURRENCY ?? 8
  │
  ├─ ensureScalarIndexes (contentHash BTREE before the reuse lookups)
  ├─ stream the scope's chunk files again; new chunks → batches, `concurrency` in flight;
  │  per batch: store.getVectorsByContentHash(hashes) → reuse stored vectors
  │  (first batch with hits embeds one of them and compares — same space only),
  │  embed the rest (embedSkippingBlocked: a text the provider refuses as
  │  "Content blocked" is split out by halving the request and skipped + logged;
  │  more than max(50, 1%) fails the run);
  │  rows go into a buffer that store.addChunks appends once it
  │  holds 4,096 rows (and at the end) — one LanceDB commit per append;
  │  progress + ETA (no inter-batch delay — 429s back off inside the embedder)
  ├─ sweep()
  │
  ├─ ensureFtsIndex (when anything new; builds only if missing / older config)
  │  + ensureScalarIndexes + maintainVectorIndex(rowsWritten) — its optimize()
  │  folds this run's appends into the existing indexes
  ├─ clear deleted_files.json and embed_pending.json
  ├─ for repoName in scope:
  │    update index_meta.json { embeddingProvider, embeddingModel,
  │                             embeddingDimensions, lastIndexedAt }
  └─ patch index_stats.json embeddingProvider; write warm-up set (CODE_SEARCH_SWAP_WARMUP=1);
     bump index_generation; log the "index run …" summary line

returns IndexStats { project, repos, totalChunks, totalTokens,
                     embeddingProvider, embeddingDimensions, ..., indexDurationMs }
```

## 4. Hybrid retrieval — `HybridRetriever.retrieve(query, opts)`

```
retriever.retrieve(query, opts):                ← src/retriever.ts
  │
  ├─ try retrieveOnce(query, opts)
  │  catch SnapshotGoneError (side index on: the generation this retriever reads was dropped)
  │       → snapshot.rebind() → retrieveOnce on the current generation, once;
  │         a second loss → SearchUnavailableError
  │
  │  retrieveOnce:
  ├─ mode = opts.mode ?? 'vector+bm25+graph'
  │  useVector = mode !== 'bm25'
  │  useBm25   = mode in {bm25, vector+bm25, vector+bm25+graph}
  │  useGraph  = mode in {vector+graph, vector+bm25+graph}
  │
  ├─ classification = classifyQuery(query)        ← src/query-classifier.ts
  │     identifier|path|error-code|natural-language|mixed → adaptive weights
  │     (vector + bm25 used; the graph weight is unused)
  │
  ├─ filterRepos = opts.repoFilter ?? opts.repos
  │      ?? (CODE_SEARCH_AUTO_ROUTE=1 && queryRouter
  │            ? queryRouter.route(query) when strategy 'filtered'
  │            : none — search all repos)
  │  filter = `repoName IN (...)` SQL fragment, ANDed with opts.filter (any SQL predicate)
  │
  ├─ Stage 1 — parallel retrieval
  │     [vec, bm25, exact, phrase] = await Promise.all([
  │       useVector ? store.vectorSearch(emb, { limit:50, filter })  : []
  │                   └─ emb: query-embedding cache (key: embedder name / model /
  │                      dimensions + query), else embedder.embedSingle
  │       useBm25   ? store.fullTextSearch(query, 50, filter)        : []
  │       bare identifier && mode !== 'vector'
  │         ? (≥3 chars ? store.searchByEntitySubstring(q, 20, filter)
  │                     : store.searchByEntityName([q], 20, filter)) : []
  │       multi-token && ≥8 chars && mode !== 'vector'
  │         ? store.phraseSearch(q, 20, filter)                       : []
  │     ])
  │
  ├─ if mode === 'vector': pack(diversifyByFile(vec)); return
  │  if mode === 'bm25':   pack(diversifyByFile(dedupe([...exact, ...phrase, ...bm25]))); return
  │
  ├─ Stage 2 — weighted RRF fusion
  │     wV = adaptiveWeights.vector ?? config.hybridWeights.vector
  │     wB = adaptiveWeights.bm25   ?? config.hybridWeights.bm25
  │     fused = reciprocalRankFusion([vec, bm25, exact, phrase], [wV, wB, 1, 1], k)
  │             score(doc) = Σ_stream weight / (k + rank);  k = CODE_SEARCH_RRF_K ?? 10
  │     fused = boostExactSymbol(fused)        ← exact entityName matches pinned first
  │     fusedPool = diversifyByFile(dedupeExactContent(fused)).slice(0, 15)
  │                 └─ ≤ CODE_SEARCH_MAX_PER_FILE (default 2) chunks per file
  │
  ├─ Stage 3 — AST expansion
  │     runs only if useGraph && graphStore && (reranker || fusedPool.length < maxChunks)
  │     seedNodeIds = resolveFusedSeeds(fused, 5)
  │           ├─ pick top fused chunks, one per file (diversify)
  │           └─ resolve <repo>::<file>::<entity> → graph node id
  │     expandedIds = tripartiteExpand(seedNodeIds)
  │           ├─ graphStore.neighborEdges([seed], 'both', undefined, 100) — one hop,
  │           │  both directions, confidence ≥ 0.7, excluding 'contains',
  │           │  ≤ 100 rows per seed
  │           └─ drop module / package nodes
  │     astChunks = await store.getChunksByEntity(parsedLookups, filter)
  │
  ├─ Stage 4 — Cross-encoder rerank
  │     candidatePool = diversifyByFile(dedupe([...fusedPool, ...astChunks]))
  │     if reranker && candidatePool.length > 1:
  │       try ranked = await reranker.rerank(query, docs, maxChunks)
  │       finalChunks = ranked.map(...)
  │       catch:    finalChunks = candidatePool   ← fall back to RRF order
  │     else finalChunks = candidatePool           ← AST chunks sit after the pool
  │
  └─ selected = packWithinBudget(finalChunks, maxTokens, maxChunks)
     return { chunks: selected, graphContext: '', totalTokens, query }
```

## 5. Repo profiling — `profileProject(project, repos, opts)`

```
profileProject(project, repos, opts):              ← src/repo-profiler.ts
  │
  ├─ blobs = resolveStorage(project, opts.config).blobs
  │
  ├─ fingerprints = extractFingerprint(repo.path) for every repo (no LLM)
  │     read signal-dense files: README, package.json, go.mod, etc.
  │     truncate to MAX_FINGERPRINT_CHARS=6000
  │     fingerprintHash = sha256(joined contents)
  │
  ├─ for each repo: cached = <repo>/profile.json
  │     !opts.force && cached.fingerprintHash === current.fingerprintHash → reuse
  │
  ├─ the rest, in batches of MAX_CONCURRENT=3 (Promise.allSettled):
  │     rawJson = await runLLM(userPrompt, PROFILER_SYSTEM_PROMPT, opts)
  │                 ↑ shims to @esankhan3/anvil-agent-core single-shot
  │     profile = parse + validate against RepoProfile schema
  │       profile.profiledAt = ISO now
  │       profile.profiledBy = model id
  │       profile.fingerprintHash = current.fingerprintHash
  │     write <repo>/profile.json
  │     a failed repo is logged and left out; the others continue
  │
  └─ return RepoProfile[]   (cached + newly profiled)
```

## 6. Service mesh inference — `inferServiceMesh(profiles, opts)`

```
inferServiceMesh(profiles, opts):                  ← src/service-mesh-inferrer.ts
  │
  ├─ Phase A — deterministic matching, per MATCH_RULE
  │     rules (edgeType / baseConfidence / threshold): kafka 0.95/0.8, http 0.85/0.6,
  │       grpc 0.95/0.8, database 0.8/0.8, redis 0.75/0.7, s3 0.8/0.8
  │     for repoA, repoB in profiles (A ≠ B; A < B for database/redis/s3):
  │       for exposed in repoA.exposes of the rule's producer type:
  │         for consumed in repoB.consumes of the consumer type
  │                         (+ repoB.exposes for database/redis/s3 — shared resources):
  │           similarity = identifierSimilarity(exposed, consumed)
  │                 └─ normalizeIdentifier: lowercase + collapse separators +
  │                    strip version + normalize path params; exact match = 1.0
  │           if similarity ≥ threshold:
  │             emit CrossRepoEdge {
  │               sourceRepo: repoA.name,        ← the exposing repo
  │               targetRepo: repoB.name,
  │               edgeType: rule.edgeType,
  │               evidence: "<A> exposes … matched with <B> … (similarity: …)",
  │               confidence: baseConfidence × similarity
  │             }
  │
  ├─ Phase B — LLM gap-fill for orphans
  │     orphans = profiles with no Phase A edge
  │     if orphans.length > 0:
  │       runLLM(orphans + their domain neighbours, SYSTEM_PROMPT)
  │       keep inferred edges with confidence ≥ 0.6 between known, distinct repos
  │       edgeType = http|kafka|grpc|database|redis|s3 when the LLM names one,
  │                  else 'llm-inferred'
  │
  └─ return [...phaseAEdges, ...phaseBEdges]
```

## 7. Cross-repo edge detection — `detectCrossRepoEdges(repos, ws)`

```
detectCrossRepoEdges(repos, workspaceMaps?)        ← src/cross-repo-detector.ts
  │
  ├─ signals = extractCrossRepoSignals(repo.path) per repo
  │     one bounded tree scan (walkFiles(dir, predicate, maxFiles=5000)) into a
  │     JSON-serializable CrossRepoSignals bundle. buildKB runs this half in the
  │     per-repo worker and persists it as <repo>/signals.json.
  │
  └─ correlateCrossRepoEdges(signals, workspaceMaps) — 14 join strategies:
       shared-npm-deps      → npm-dep
       shared-types         → shared-type
       env-var-correlation  → env-var
       event-schemas        → event-schema   (shared event / topic names)
       api-endpoints        → http           (routes ↔ HTTP clients)
       workspace-deps       → workspace-dep
       grpc-services        → grpc
       database-schemas     → database
       redis-key-patterns   → redis
       s3-buckets           → s3
       openapi-schemas      → api-contract
       docker-compose-links → http
       k8s-service-refs     → http
       shared-constants     → shared-constant

each strategy → CrossRepoEdge { sourceRepo, sourceNode, targetRepo, targetNode,
                                 edgeType, evidence, confidence }
A failing strategy is skipped; the others still run.
```

## 8. AST graph construction — `buildAstGraph(repoPath, opts)`

```
buildAstGraph(repoPath, { workspaceMap? })          ← src/ast-graph-builder.ts
  │
  ├─ Pass 0: Workspace nodes
  │     if workspaceMap: add a node per package
  │
  ├─ Pass 1: Walk + entity extraction
  │     for file in walkDir(repoPath):
  │       try tree-sitter (await ensureTreeSitter)
  │             parseFile(filePath, content, langFromExt)
  │             yields TreeSitterEntity[] (functions, classes, methods, types)
  │       fall back to regex when tree-sitter language unsupported
  │       add nodes: <repoName>::<filePath>::<entity>
  │
  ├─ Pass 2: Import resolution
  │     for each import:
  │       resolve relative ('./foo')        → file id
  │       resolve module path ('@org/pkg')  → workspace package node
  │       extractNamedImports → entity-level 'uses' edges
  │
  ├─ Pass 3: Type reference edges
  │     scan entity bodies for type refs in signatures
  │
  ├─ Pass 4: Call disambiguation
  │     resolve callee names against importGraph + symbolToIds (multi-candidate)
  │
  ├─ Pass 5: Inheritance resolution
  │     class extends / implements → edges
  │
  ├─ Pass 6: Package → file 'contains' edges
  │
  └─ return GraphifyOutput { nodes, links }
       each edge carries 'confidence' (0..1); retrieval expansion and
       trace_path follow only edges with confidence ≥ 0.7 (a flat filter)

incrementalGraphUpdate(existingGraph, changedFiles, deletedFiles, repoPath, opts):
  ├─ drop nodes whose file is in deletedFiles or changedFiles
  ├─ drop edges touching dropped nodes
  ├─ buildAstGraph subset for changedFiles (re-parse only those)
  └─ merge new nodes + edges back in
```

## 9. Project graph LLM build — `buildProjectGraph(project, factoryYamlPath, opts)`

```
buildProjectGraph(project, factoryYamlPath, opts):  ← src/project-graph-builder.ts
  │                                                    (run by the CLI `graph` command)
  ├─ context = assemble:
  │     factory.yaml summary
  │     <repo>/GRAPH_REPORT.md per repo
  │     cross-repo edges (+ evidence, first 30) from the system graph store
  │       (storage.graph(): system_graph.sqlite, else system_graph_v2.json)
  │
  ├─ opts.dryRun → return a stub graph (model 'dry-run'), no call
  │
  ├─ provider = detectProvider(opts.provider)
  │     first available of claude-cli, gemini-cli, anthropic, openai, gemini,
  │     openrouter, opencode (API keys from the environment)
  ├─ result = await callLLM(provider, SYSTEM_PROMPT, promptFromContext, opts.model)
  │             ↑ this module's own HTTP / CLI calls, not runLLM
  │
  ├─ projectGraph: ProjectGraph = parse JSON     (invalid JSON → one retry with a nudge)
  │     { meta { generatedAt, model, provider, costUsd, durationMs },
  │       architectureSummary, repoRoles, communityLabels,
  │       relationships, keyFlows }
  │
  ├─ write <KB>/PROJECT_GRAPH.json
  └─ write <KB>/PROJECT_SUMMARY.md  (markdown summary for humans)

loadProjectGraph(project)         → ProjectGraph | null
loadProjectSummary(project)       → string | null
getProjectGraphStatus(project)    → { exists, generatedAt, model, costUsd }
estimateProjectGraphCost(project) → tokens + USD estimate (no LLM call)
```

## 10. Single-shot LLM runner — `runLLM(prompt, system, opts)`

```
runLLM / runClaude / runGemini / isLlmAvailable / resetLlmConfig
  │
  └─ re-export from @esankhan3/anvil-agent-core (src/single-shot.ts)
       │
       ├─ Mode resolution:
       │     ANVIL_LLM_MODE='cli' → spawn claude --output-format stream-json
       │                             (legacy alias: CODE_SEARCH_LLM_MODE)
       │     ANVIL_LLM_MODE='api' → fetch Anthropic /v1/messages or OpenAI compat
       │     ANVIL_LLM_MODE='none' → throw
       │     unset:
       │       API key present?    → 'api'
       │       claude on PATH?     → 'cli'
       │       else                → 'none'
       │
       ├─ withInvokeSpan opens gen_ai.invoke OTel span
       └─ returns ClaudeResult { result, costUsd, inputTokens, outputTokens, durationMs }

Used by:
  src/repo-profiler.ts             — RepoProfile generation
  src/service-mesh-inferrer.ts     — Phase B gap-fill
  src/rag-evaluator.ts             — answer + judge
  src/indexer.ts                   — isLlmAvailable() guards Steps 2 + 6
```

## 11. Vector store I/O — write, read, delete

```
VectorStore.init({ healCorrupt? }):
  ├─ lancedb.connect({ uri, storageOptions?, session? })
  ├─ try openTable(tableName)       ← 'chunks', or 'chunks_side' for the side index
  │     healCorrupt (write path only): force a read; a corrupt table is dropped and
  │     rebuilt from the chunk files. A reader never deletes anything.
  └─ catch → table created on first write
     (no FTS / scalar / vector index is built here: the write path calls
      ensureFtsIndex, ensureScalarIndexes and maintainVectorIndex)

VectorStore.upsertChunks(chunks) / addChunks(chunks, { skipIndex? }):
  └─ ensureColumns (derived columns an older table lacks)
     table.add(chunks.map(chunkToRow))        ← vector = embedding, + contentSplit, contentHash

Every read builds a QuerySpec and runs it on the store's TableExecutor
(LocalExecutor on the open table, RemoteExecutor on the search host,
MergingExecutor over main + side):

VectorStore.vectorSearch(embedding, { limit, filter?, nprobes? }):
  └─ { kind: 'vector', where: filter,
       nprobes: opts | index config | CODE_SEARCH_VECTOR_NPROBES | calibrated | 150 }
       returns ScoredChunk[] with source: 'vector'

VectorStore.fullTextSearch(query, limit, filter?):
  ├─ { kind: 'fts' } on contextualizedContent
  ├─ + { kind: 'match' } of the camelCase-split query on contentSplit
  │     (single identifier: every part must match — checked per part, re-run with 4× rows
  │      when a full page lost rows)
  └─ merged by id, summed scores; returns source: 'bm25'

VectorStore.searchByEntityName(names, limit, filter?)   → scan: entityName IN (…)     source: 'exact'
VectorStore.searchByEntitySubstring(query, limit, filter?)
  └─ trigram match on entityName (≥ 3 chars and the index exists), else ILIKE scan;
     rank exact > prefix/suffix > infix, shorter names first
VectorStore.phraseSearch(query, limit, filter?)         → { kind: 'phrase' }          source: 'phrase'

VectorStore.getChunksByEntity(lookups, filter?):
  └─ for each {repoName, filePath, entityName?}:
       build WHERE clause matching all three columns (ANDed with filter)
       union the result sets

VectorStore.fileChunkRanges(files):
  └─ scan: repoName IN (…) AND filePath IN (…), 100 files at a time,
     keep only the exact (repoName, filePath) pairs asked for

VectorStore.deleteFileChunks(project, repoName, filePaths):
  └─ table.delete(`project='${project}' AND repoName='${repoName}'
                    AND filePath IN (${filePaths.map(quote).join(',')})`)
```

## 12. Embedder + reranker fallbacks

```
createEmbeddingProvider(config):
  switch config.provider:
    'codestral'|'mistral'   → CodestralEmbedder
    'voyage'                → VoyageEmbedder
    'openai'                → OpenAIEmbedder
    'ollama'                → OllamaEmbedder
    'gemini-oauth'|'gemini' → GeminiOAuthEmbedder
    'openai-compatible'|'custom' → OpenAICompatibleEmbedder
    'auto'                  → see "auto" decision tree above
    default                 → throw with provider list

createReranker(provider):
  switch provider:
    'ollama'                → OllamaReranker (qwen2.5-coder:7b @ localhost:11434)
    'cohere'                → CohereReranker
    'voyage'                → VoyageReranker
    'openai-compatible'|'custom' → OpenAICompatibleReranker
    'none'                  → null
    default:
      CODE_SEARCH_RERANKER_BASE_URL set? → OpenAICompatibleReranker
      else                                → OllamaReranker

Reranker failures inside HybridRetriever.retrieve:
  try reranker.rerank(...)
  catch → finalChunks = candidatePool   ← graceful RRF-order fallback
                                         (Ollama down, network timeout, etc.)
```

## 13. Side-index run — `runSideIndex(ctx)` (`CODE_SEARCH_SIDE_INDEX=1`)

Replaces the body of `embedChunks`. Writes go to table versions no reader
opens until the manifest names them.

```
runSideIndex:                                         ← src/side-index/side-run.ts
  │
  ├─ g = readSideManifest(blobs); open main ('chunks') and side ('chunks_side')
  │
  ├─ no manifest (bootstrap)
  │     main has no rows → embedAll() (the flag-off embed) first
  │     bootstrapBase: ensure main's indexes; create an empty side table with main's
  │       schema + non-vector indexes; commits[repo] = sha for every repo whose rows in
  │       main match its chunk file by (id, contentHash) fingerprint
  │  manifest → rollbackToManifest: checkout + restore both tables to the pinned
  │             versions, delete a leftover side_manifest.json.tmp
  │
  ├─ decision = decideFold(g, now)                    ← §14
  │     fold due → pruneMainWhenDue; disk budget ok?
  │       no  → record side_fold_skip.json, carry on as a plain side run
  │       yes → startFoldAttempt (side_fold_attempt.json) → foldSideIntoMain
  │
  ├─ scope = repos whose indexed sha ≠ g.commits[repo], or in embed_pending.repos,
  │          or not in g.commits, plus g.commits repos buildKB removed
  │     empty scope and no fold-in → "nothing to publish" (pay main's prune debt,
  │     clear released quarantines) and return
  │
  ├─ applySideDiff(scope)
  │     per repo: desired rows (id, digest, contentHash) from <repo>/chunks.ndjson
  │               vs rows in main and side (same repo, at the base versions)
  │       main holds exactly the desired rows of an id, side none → keep
  │       else: dead main rows → delete from main by id (tombstones)
  │             dead side rows → delete from side by (id, contentHash)
  │             missing rows   → embed (vectors reused by contentHash from pinned
  │                              tables; blocked texts skipped) → add to side
  │     side: ensureFtsIndex + ensureScalarIndexes + optimizeIndexes (no prune)
  │
  ├─ verify (new main + side versions)
  │     scope repos: (id, digest) multiset == plan, no id live in both tables
  │     side has main's non-vector indexes; no index leaves rows unindexed
  │     after a fold-in: every other repo's (id, contentHash) fingerprint unchanged
  │   differences owned by repos, within max(5, 2% of scope):
  │       restore both tables, redo the run without them (they stay at their published
  │       rows and commit → manifest.quarantine), verify again
  │   any other difference, or too many repos → rollbackToManifest, throw
  │
  ├─ publish: writeSideManifest (generation + 1, new pins, commits, blocked,
  │           prev / recent versions, quarantine)       ← atomic
  │     bump index_generation
  │     embed_pending.json = { all: true }; deleted_files.json = []
  │     fold-in: write vector_index.json, delete side_fold_attempt.json and the fold skip
  │     record the embedding space on the repos written
  │
  └─ prune old versions: side always; main only when no fold-in ran and its debt is due
     log "side index: published generation N …"
```

## 14. Fold-in — `decideFold` and `foldSideIntoMain`

```
decideFold(manifest, now):                            ← src/side-index/triggers.ts
  window = parseFoldWindow(CODE_SEARCH_FOLD_WINDOW ?? '21:00-01:00')      ← UTC, may cross midnight
  heavy  = now inside parseFoldWindow(CODE_SEARCH_FOLD_HEAVY_WINDOW ?? the fold window)
  inside the window, not folded since the window started:
      side.rows > 0                              → { fold, reason: 'window' }
      main.deletedRows ≥ 5% of main.rows         → { fold, reason: 'deletions' }
  side.rows ≥ CODE_SEARCH_SIDE_MAX_ROWS (10000)
      and (CODE_SEARCH_FOLD_SIZE_TRIGGER ≠ '0' or inside the window) → { fold, reason: 'size' }

foldSideIntoMain({ main, side, g, heavy, retrainBackoff, calibration? }):   ← fold-in.ts
  ├─ 2. copy the side rows of the pinned side version into main (4096-row appends)
  ├─ 3. maintainVectorIndex(main, …, { allowRetrain: heavy && !retrainBackoff,
  │                                    allowCalibration: heavy, sideIndex: true,
  │                                    cleanupOlderThan: foldPruneCutoff(g, …) })
  │       one optimize: folds every index, compacts, prunes versions older than the cutoff;
  │       a due retrain / calibration outside the heavy window is deferred
  │       (retrainDeferredSince / calibrationDeferredSince in the record);
  │       the record stays in memory until the fold-in is published
  └─ 4. delete every row of the side table (a new, empty version)

disk budget (before the fold-in, and before a main prune):   ← disk-budget.ts
  need = (CODE_SEARCH_FOLD_DISK_FACTOR (2) × live index bytes + small-fragment bytes) × 1.1
  free = statfs of main's directory;  free < need → skip, log a warning once per episode
  a main prune needs one index copy instead of FOLD_DISK_FACTOR

after the publish: manifest.mainPruneAfter = publish time + 1 h + measured duration;
the first later run inside the window with the disk budget prunes main's pre-fold
versions (pruneMainWhenDue) and removes the debt fields.
```

## 15. Search host — a request and a swap

```
reader process (CODE_SEARCH_SEARCH_HOST_SOCKET set)         search host
  RemoteExecutor.run(spec) ──frame { id, op:'run', project, spec, snapshot? }──►
                                                             decode spec, wait for a slot
                                                             (32 queries, 8 vector at once)
                                                             table = this project's open table
                                                             snapshot named? → that generation's
                                                               executor, else the current one
                                                             buildQuery(spec) → run → Arrow IPC
  ◄── frame { id, ok, noTable? } + Arrow bytes ───────────
  host gone / connection lost → reconnect (≤ 10 s), resend once → SearchUnavailableError
  named generation not held → { ok:false, retryable:true, error:'snapshot-gone' }
                              → SnapshotGoneError → the retriever rebinds and searches again

every 30 s per open table (pollMs):
  fingerprint = side:<manifest generation>  |  index_generation (flag off)
  changed → reopen:
    flag off:  openTable('chunks'); if CODE_SEARCH_SWAP_WARMUP=1: warmUp(new) → swap
    flag on:   openSnapshot(manifest)       ← both tables checked out at the pinned versions
               warmUp when fold epoch changed (or CODE_SEARCH_SWAP_WARMUP=1)
               swap: new snapshot current, old one kept as previous
               old one dropped when unused and 120 s passed, or a newer swap happened

warmUp(next):
  page cache: files modified since the last swap, vector index files first, ≤ 60 s
  readWarmupSet(warmup_set.json) → reference round on the current handle (40 specs)
  rounds of 40 specs, 2 at a time on the new handle, until two steady rounds in a row,
  CODE_SEARCH_SWAP_WARMUP_SECONDS (180) or 600 queries; a fold-in generation that
  ends on the time budget gets up to two more budgets
```

## 16. Retriever cache — `getRetriever(project)`

```
getRetriever(project, config?):                       ← src/indexer.ts
  ├─ cached for (project, embedding space, retrieval config)?
  │     within CODE_SEARCH_RETRIEVER_TTL_MS (30000)  → return it, no storage read
  │     TTL passed → fingerprint = side:<generation> | index_generation | file mtimes
  │                  changed → buildRetriever in the background (current one keeps serving);
  │                  swap when built, close the old one 30 s later
  └─ not cached → buildRetriever:
        side index on → bindReader (host's or manifest's generation; null = no manifest yet)
        store.init(); store.setCalibratedNprobes(vector_index.json nprobes of the current method)
        graph = storage.graph()
        embedder = createEmbeddingProvider(config.embedding)
        every repo's index_meta.json: provider / model / dimensions must match the
          embedder, else throw "Vector-space mismatch"
        reranker = createReranker(config.retrieval.reranker)
        queryRouter only when CODE_SEARCH_AUTO_ROUTE=1
        new HybridRetriever(store, embedder, graph, config, reranker, queryRouter)
```
