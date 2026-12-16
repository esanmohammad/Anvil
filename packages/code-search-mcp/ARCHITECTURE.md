# `@esankhan3/code-search-mcp` — Architecture

Reference for what physically lives in `packages/code-search-mcp/src/` and how
the modules wire together. No future-tense roadmap content — only what
compiles today.

Everything added after the core search server is **off by default** and
switched on by an environment variable: the file tools and `grep_code`
(`CODE_SEARCH_FILE_TOOLS`), versioned clones (`CODE_SEARCH_FRESH_CLONES`), the
merge poller (`CODE_SEARCH_MERGE_POLL_SECONDS`), index on change
(`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES`), the side index
(`CODE_SEARCH_SIDE_INDEX`), the search host (`CODE_SEARCH_SEARCH_HOST`) and its
swap warm-up (`CODE_SEARCH_SWAP_WARMUP`). With none of them set the server
lists 17 tools and behaves as a plain index-and-search server.

## 1. Layered module map

```
                     ┌──────────────────────────────────────┐
                     │ MCP clients: Claude Code / Desktop / │
                     │ Cursor / any MCP-aware tool          │
                     └──────────────────────────────────────┘
                                       │
                              stdio    │   HTTP
                          ┌────────────┴────────────┐
                          ▼                         ▼
              ┌────────────────────────┐  ┌────────────────────────┐
              │ src/index.ts (CLI)     │  │ Remote HTTP server     │
              │  argv → mode dispatch  │  │ (another `code-search- │
              │                        │  │  mcp --serve` instance)│
              │  remote / local / serve│  └────────────────────────┘
              └────────────────────────┘
                  │           │           │
            remote│      local│           │serve
                  ▼           ▼           ▼
       ┌──────────────┐  ┌──────────────────────────────────────┐
       │ remote-proxy │  │ server.ts:startServer                │
       │ (stdio loop  │  │   loadServerConfig                   │
       │  forwards to │  │   stdio: autoIndex → connect         │
       │  /mcp)       │  │   HTTP:  startHttpTransport (bind)   │
       └──────────────┘  │          → autoIndex                 │
                         │   schedule auto-reindex              │
                         │   freshness (poller, index on change)│
                         └──────────────────────────────────────┘
                                            │
        ┌──────────────────────┬────────────┴──────────┬───────────────────┐
        ▼                      ▼                       ▼                   ▼
┌───────────────────┐ ┌───────────────────┐ ┌───────────────────┐ ┌───────────────────┐
│ tools/            │ │ resources/        │ │ middleware/auth   │ │ file-tool support │
│  search, graph    │ │  resources        │ │ + rate limiter    │ │  ref-cache/pool   │
│  profile, index   │ │                   │ │                   │ │  grep-pool        │
│  files, grep      │ │                   │ │                   │ │  zoekt/  github/  │
│  commits          │ │                   │ │                   │ │  fresh/           │
└───────────────────┘ └───────────────────┘ └───────────────────┘ └───────────────────┘
        │                      │
        └──────────┬───────────┘
                   ▼
   ┌─────────────────────────────────────┐
   │ @anvil/knowledge-core               │
   │   getRetriever / KnowledgeIndexer   │
   │   loadProfile / discoverRepos       │
   │   getKnowledgeBasePath              │
   │   indexFromPath                     │
   │   side index (sideIndexOn, …)       │
   └─────────────────────────────────────┘
                   │
                   ▼
    ┌───────────────────────────────┐
    │ <KB>/<project>/               │
    │   lancedb/                    │
    │   system_graph.sqlite         │
    │   <repo>/graph.json           │
    │   <repo>/profile.json         │
    │   <repo>/index_meta.json      │
    └───────────────────────────────┘
```

The file tools, `grep_code` and `list_commits` do not go through the index:
they read the clone root directly, ask `zoekt-webserver` over gRPC, or ask
GitHub (§7.5–§7.9).

## 2. Three operating modes (`src/index.ts`)

The single binary `code-search-mcp` first runs `parseCliFlags(argv)`
(`core/config.ts`), which splits off every config flag — `--<dotted.path>
<value>` plus the `--port` / `--host` / `--transport` / `--auth` shorthands
for `server.port` / `server.host` / `server.transport` / `auth.mode` — and
reports flags that name no config leaf (exit 2). The remaining mode flags are
order-independent and pick `mode: 'remote' | 'local' | 'serve'`:

| Mode | When | What it spawns |
|---|---|---|
| `remote` (default) | `code-search-mcp` (no flags) or `--remote URL` or any `http(s)://...` bare arg | `startRemoteProxy({ serverUrl, apiKey })` — stdio MCP server forwarding to a remote `/mcp` |
| `local` | `--local [path\|github:org[/pattern]]` (or a bare path) | Discovers/clones repos → `startServer(project, dirPath)` over stdio. Project defaults to the source's basename; `--local --project p` with no path serves an existing index |
| `serve` | `--serve [path]`, in any order with `--local <path>` | `startServer(project, dirPath)` over Streamable HTTP. Project defaults to `"default"` |

Mode flags:

```
--remote <url>           Remote server URL (also accepts bare URL arg)
--local [path|github:..] Local source (stdio unless --serve)
--serve [path]           HTTP server mode (Streamable HTTP on /mcp)
--api-key <key>
--project <name>         Validated: one path segment, not daemon/projects
--token <token>          GitHub token
--force                  Re-index at startup even if an index exists
--print-config           Print the resolved config (redacted) and exit
--help / -h
```

There is also one subcommand, checked before any flag parsing:
`code-search-mcp clone-update --root <dir> [--concurrency 8] < folders`
(`fresh/clone-versions.ts:cloneUpdateMain`, §3.6). It updates versioned clones
for an external repo sync, prints one `<folder><TAB>advanced|same|skipped-locked|failed
<reason>` line per folder read from stdin, and exits 0 unless its arguments
are wrong (2).

There is no SSE transport: `--transport sse` / `CODE_SEARCH_TRANSPORT=sse`
exit 2 with an error. The config layers are resolved once
(`loadServerConfig({ cli, workspaceDir })`, workspace layer = the source
path or the cwd), `exportDataDir` hands `storage.dataDir` to knowledge-core,
and `configureLogger` applies `telemetry.structuredLogs`.

Remote mode env fallback: `CODE_SEARCH_SERVER` /
`CODE_SEARCH_REMOTE_URL`, `CODE_SEARCH_API_KEY` /
`CODE_SEARCH_AUTH_API_KEY`.

GitHub source: `github:<org>[/<pattern>]` clones to
`~/.code-search/<org>/` via `cloneOrUpdateOrg` (gh CLI preferred,
GitHub API fallback).

## 3. Server lifecycle (`src/server.ts`)

### 3.1 `ServerContext`

Shared state across tools and HTTP handlers:

```ts
interface ServerContext {
  projectName: string;
  directoryPath: string | null;  // the clone root (set by startup, or by POST /index)
  indexReady: boolean;
  startedAt: number;
  indexing: IndexingState;       // index-status.ts (§3.4)
  workers?: WorkerMemory[];      // cluster worker: every worker's memory (§3.2.1)
  searchHost?: SearchHostState;  // cluster worker with a search host (§3.2.2)
  freshness?: Record<string, unknown>; // cluster worker: the merge poller's state (§3.6)
}
```

### 3.2 `startServer(projectName, directoryPath, { force? })`

The server process is the index writer for the project it serves and
searches in-process — it never routes to a running `code-search-daemon`
(only the CLI's `pickBackend` does). Don't run a daemon and a server on the
same project + data dir.

1. `loadServerConfig()` — the cached resolved config.
2. Log resolved LLM mode (`disabled` / `api → ...` / `cli → ...`), which
   honours an explicit `llm.mode` (incl. `none`) the way agent-core does.
3. `autoIndex(ctx)` — if the writer's `index_stats.json` shows a
   finished embed (`embeddingProvider !== 'pending'`), or the legacy local
   layout exists (`lancedb` + `system_graph.sqlite` or
   `system_graph_v2.json`) → `ctx.indexReady = true` (unless `force`).
   Else if `directoryPath` set → `trackedIndex(ctx, ..., { label:
   'auto-index' })`. Else log "tools will return empty results."
   - stdio → `autoIndex`, then `StdioServerTransport` + `server.connect`.
   - HTTP → `startHttpTransport(opts)` first, then `autoIndex`: `/health`
     answers and `/ready` is 503 while the startup index runs.
4. `indexing.reindexIntervalMs > 0` (any config layer) →
   `setInterval(...).unref()` running `trackedIndex(..., { label:
   'auto-reindex' })`, skipped while an index runs.
5. HTTP only, in the writer (a single process or the cluster primary):
   `startFreshness` (§3.6) — garbage collection of retired clone versions, the
   merge poller and the index-on-change scheduler, each only when its variable
   is set.

`indexing.autoIndex` (`CODE_SEARCH_AUTO_INDEX`) is parsed into the config and
passed on to knowledge-core, but the server never consults it: step 3 runs
whatever it is set to.

`collectIndexMetrics(project, config, lastSuccess)` refreshes the index
gauges per `/metrics` scrape (see §4).

### 3.2.1 Cluster mode (`CODE_SEARCH_WORKERS`)

`CODE_SEARCH_WORKERS=N` (2–16) with an HTTP transport turns the process
into a `node:cluster` primary that forks N workers sharing the listen port.

- **Workers** serve HTTP only and never write: `POST /index` is forwarded
  to the primary over IPC (`csm:index` → `csm:index-result`, HTTP status
  preserved). Their `ctx.indexing` / `indexReady` / `directoryPath` /
  `freshness` mirror the primary's (`csm:state`, pushed every 250 ms when
  changed and on worker start), so `/status`, `/ready` and
  `/admin/api/status` report the writer's state from any worker. Rate-limit
  and quota checks go to the primary (`csm:rate`), so a limit applies to the
  whole server, not per worker (fallback to the worker's own window if the
  primary doesn't answer in 2 s). Each worker sends its
  `process.memoryUsage()` (rss, heapUsed, external, arrayBuffers) to the
  primary at start and every 5 s (`csm:memory`); `csm:state` carries the
  latest of every worker, so `/status` and `/admin/api/status` list them all
  (`workers`) from any worker.
- **The primary** never serves HTTP. It forks the workers and is the sole
  writer: the startup `autoIndex`, the reindex schedule, the freshness
  components (§3.6) and forwarded index requests each run in a child process
  (`src/index-child.ts`: it says `ready`, gets one `run`, sends `progress` /
  `detail`, ends with `done` or `error`). The run's CPU and memory stay off
  the primary, so it keeps handing connections to the workers, and a run that
  dies (killed for memory, say) fails alone: the server keeps serving and the
  next run retries. The child raises its own `oom_score_adj` (Linux), so the
  kernel kills it before a worker. A server start does not recalibrate the
  vector index's `nprobes` by itself; only a change does (knowledge-core
  `maintainVectorIndex`). After each successful index it broadcasts
  `csm:invalidate` (the index is ready), then sends `csm:warm` to each
  listening worker in turn (it waits for the matching `csm:warmed`, at most
  2 min): the worker builds a search for the new index (`refreshRetriever`)
  and swaps it in, serving the old one until then, so no search waits on a
  rebuild. One at a time because the first rebuild refreshes the shared
  query-router cache that the others then load. It respawns workers that die
  and forwards SIGINT/SIGTERM to them and to a running index child; a worker
  or index child whose primary is gone exits.
- **Pools.** Two limits that must hold for the whole cluster live in the
  primary, and workers ask for them over IPC (`grep-pool.ts`, `ref-pool.ts`):
  - `grep_code` concurrency: the primary holds the only `ConcurrencyGate`
    (`serveGrepPool`); a worker takes a slot (`csm:grep-acquire` →
    `csm:grep-granted`, or `csm:grep-busy` when the queue is full) before its
    gRPC call and gives it back (`csm:grep-release`) after. So
    `CODE_SEARCH_GREP_CONCURRENCY` is per pool, not per worker. A worker that
    exits frees its slots.
  - The ref cache (§7.8): the primary owns the one `RefCache`
    (`serveRefPool(localRefStore())`); a worker leases a checkout over IPC
    (`csm:ref-acquire` → `csm:ref-ready` / `csm:ref-error`) and releases it
    when its call ends (`csm:ref-release`). A worker that leaves a wait does
    not stop the fetch, so a retry hits the cache; a worker that exits frees
    its leases.
  - Without cluster mode both run in the one process and use no IPC.

### 3.2.2 Search host (`CODE_SEARCH_SEARCH_HOST=1`)

Off by default, and ignored outside cluster mode. With it, one process runs
every LanceDB read of the workers, so one LanceDB cache serves them all
instead of one cache (plus its native memory) per worker:

```
                 ┌──────────── primary (no HTTP) ────────────┐
                 │ forks + restarts: search host, workers,    │
                 │ index-child (per run)                      │
                 └───┬───────────────┬───────────────────┬───┘
         HTTP ──► worker 1..N        │ IPC: refresh,      │ fork per run
         (MCP)   VectorStore logic   │ stats              │
                 + RemoteExecutor ─► search host        index-child
                   (Unix socket)     one LanceDB         (writer, own
                                     connection +        LanceDB, no
                                     Session per project socket)
```

- `src/search-host.ts`, forked by the primary before the workers (the
  index-child pattern: `ready` → `start {socketPath, config, limits}` →
  `listening`; then `refresh` / `stats` requests answered by id). It runs
  knowledge-core `startSearchHost` on `<os.tmpdir()>/csm-search-<primaryPid>.sock`
  (mode 0600; a stale file is removed first): tables open on first use,
  lazily consistent; a table moves to the writer's latest version only on
  `refresh` or a changed `index_generation` (30 s poll).
- **Query limits** (`searchHostLimits`): at most
  `CODE_SEARCH_SEARCH_HOST_MAX_QUERIES` (default 32) queries run at once, of
  which at most `CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES` (default 8) are
  vector queries; the rest queue. A value that is not a positive integer
  means the default; a vector limit above the total is lowered to it. The
  host's libuv thread pool bounds LanceDB's async calls, so raising the
  limits on a bigger machine may also need `UV_THREADPOOL_SIZE`.
- Restarted when it exits, after 1, 2, 5, then 10 s while it keeps exiting
  (1 s again once it ran a minute). A host that answers none of 3 `stats`
  requests in a row (5 s each) is taken for hung and killed (SIGKILL), so
  it restarts the same way. Killed after the workers on
  SIGTERM/SIGINT; it closes its socket on SIGTERM and when the primary goes
  away.
- Only the workers get `CODE_SEARCH_SEARCH_HOST_SOCKET` (`cluster.fork`
  env, respawns included): knowledge-core's `resolveStorage` then builds
  their `VectorStore`s on a `RemoteExecutor` and opens no LanceDB. The
  primary and the index child never have it, so the writer keeps its own
  connection. nprobes stays a worker decision, sent in each vector query.
- Only the host gets `searchHostConfig(resolvedKnowledgeConfig())`:
  `CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES`, parsed as
  `STORAGE_CACHE_MAX_BYTES` is (a positive integer, else ignored), replaces
  the shared LanceDB cache budget. The primary, the workers and the index
  child keep `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES`. Only the host gets
  `searchHostEnv()`: `MALLOC_ARENA_MAX=8` (glibc's malloc arenas, which
  otherwise keep memory freed by LanceDB's many threads) unless the
  environment sets it. `stats.mallocArenaMax` shows the value in effect.
- While the host is down a worker's query waits for it (up to 10 s, then
  `search temporarily unavailable`); a query whose connection dropped is
  sent once more to the restarted host. No worker falls back to opening
  LanceDB itself: that would multiply memory exactly when it ran out.
- After each successful run the primary sends the host `refresh` (next to
  `csm:invalidate`; the host answers within 60 s or the primary moves on) and
  the workers' warm-ups wait for it, so their new searches read the new index.
- **Swap warm-up** (`CODE_SEARCH_SWAP_WARMUP=1`): each index run also writes
  a `warmup_set.json` blob, 400 query specs sampled from the index's own
  chunks (never user queries; vector entries carry the chunk's stored vector,
  so no embedding call is made). Before the host moves to a new table
  version it reads the new files into the page cache and runs those queries
  against the new version, for up to `CODE_SEARCH_SWAP_WARMUP_SECONDS`
  (default 180) or 600 queries, so readers are not handed cold caches. A
  failed warm-up swaps anyway. With the side index on, a fold-in generation
  is always warmed, with or without the flag (§3.7).
- The primary asks for the host's `stats` every 5 s and adds
  `searchHost {up, pid, restarts, stats}` to `csm:state`: `stats` has the
  host's memory and `mallocArenaMax`, its limits, its LanceDB cache (bytes,
  items and the budget `maxBytes`), queries in flight and queued, queue wait
  and query time p50/p95/max over its last 1000 queries, and each table's
  version.
- Rollback: unset `CODE_SEARCH_SEARCH_HOST` and restart; nothing on disk
  changes.

### 3.3 `createMcpServerInstance(ctx)` — per-request MCP wiring

```
const server = new Server({ name: 'code-search-mcp', version: PACKAGE_VERSION },
                          { capabilities: { tools: {}, resources: {} } });
allTools = [...registerSearchTools, ...registerGraphTools,
            ...registerProfileTools, ...registerIndexTools,
            ...registerFileTools, ...registerGrepTools, ...registerCommitTools];
server.setRequestHandler('tools/list',     () => ({ tools: allTools }));
server.setRequestHandler('tools/call',     handleSearchTool || handleGraphTool
                                           || handleProfileTool || handleIndexTool
                                           || handleFileTool || handleGrepTool
                                           || handleCommitTool
                                           || { error: 'Unknown tool: ...' });
server.setRequestHandler('resources/list', () => ({ resources }));
server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates }));
server.setRequestHandler('resources/read', handleResource);
```

`registerFileTools` / `registerGrepTools` / `registerCommitTools` return `[]`
unless `CODE_SEARCH_FILE_TOOLS=1`, and their handlers return `null` then, so a
call to them is `Unknown tool`. The last three handlers get the request's
`AbortSignal` (the SDK aborts it when the HTTP request closes), so a client
that cancels or disconnects stops a queued or running read or grep.

### 3.4 `trackedIndex(ctx, project, dirPath, opts)`

Wraps `indexFromPath` (knowledge-core) with status accounting. It is the one
gate for every run (startup, schedule, `POST /index`, index on change): when
`indexing.status === 'indexing'` it throws `HttpError(409)`, and the check and
the status change have no `await` between them.

- Sets `indexing.status = 'indexing'`, phase `starting`, tells the
  index-on-change scheduler (`onRunStart`).
- Streams progress via `onProgress` + `onDetailedProgress` (updates
  `phase`, `percent`, `message`). Progress lines starting `WARN ` (the side
  index's quarantine and systemic-failure lines) are logged as warnings.
  `onProgress` also keeps the last end-of-run summary line the indexer logs
  (`parseRunSummary`).
- On success: drops the cached retriever (`invalidateRetriever`), sets
  `indexReady`, `lastSuccess`, `lastDurationMs`, and calls `recordRunSuccess`.
- On error: `status = 'error'`, `error`, `recordRunFailure`, rethrow.
- In cluster mode the run is `indexInChildProcess` (a fork of
  `index-child.js`) instead of an in-process `indexFromPath`.

**Status shape** (`index-status.ts`; served as the `indexing` block of
`/status` and `/admin/api/status`, with `elapsedMs` added). There is no event
history:

| Field | Meaning |
|---|---|
| `status`, `phase`, `message`, `percent`, `startedAt`, `error` | the current or last run |
| `lastSuccess`, `lastDurationMs` | the last run that ended without error, changed or not |
| `failures` | the last 20 failed runs, newest last: `{ at, message, durationMs }`; successes never push them out |
| `updates` | the last 20 successful runs that changed the index: `{ at, label, kind, changedRepos, rowsWritten, rowsDeleted, durationMs }`; `kind` is `side run`, `full run` or `fold-in (<reason>)` |
| `lastChecked` | `{ at, noChangeRunsSinceLastUpdate }`: every successful run sets `at`; a run that changed nothing only bumps the counter, a changing run resets it to 0 |

"Changed" comes from the summary line the indexer logs at the end of each
embed: rows written > 0, rows deleted > 0, or a fold-in. A success without
that line is the indexer's "all repos up to date" early exit and counts as no
change. A run that quarantined repos (§3.7) is a success but also adds a
`failures` entry naming each repo (at most 10) and its reason.

### 3.5 Reindex interval (`core/config.ts:parseReindexInterval`)

`indexing.reindexIntervalMs` from any layer (`CODE_SEARCH_REINDEX_INTERVAL`,
YAML `indexing.reindex_interval_ms`, `--indexing.reindex-interval-ms`) is
normalised by the resolver, so `--print-config` shows what the server runs:

| Value | Result |
|---|---|
| unset / `0` / `none` | `0` (disabled) |
| `30m` / `1h` / `6h` (any `\d+(m\|h)`) | converted to ms |
| a number of ms ≥ 60000 | as is |
| anything else (`90s`, `abc`, < 1 minute) | `0` + one stderr warning ("invalid reindex interval") |

### 3.6 Freshness (`src/fresh/`, `startFreshness`)

Keeps the clones, the grep index and the semantic index close to GitHub
without waiting for a full reindex. All three parts are off by default, run
only in the writer (a single HTTP process or the cluster primary, never on a
worker or in stdio mode), and need `directoryPath` (the clone root) to be
known; if a restart left it unset they wait for a `POST /index` to name it.

**Versioned clones** (`CODE_SEARCH_FRESH_CLONES=1`, `fresh/clone-versions.ts`).
Each repo folder under the clone root is a relative symlink to a version
directory `.versions/<folder>/<n>-<sha12>`. An update builds the next version
beside the current one (working tree and objects hard-linked, the rest of
`.git` copied), fetches and checks out there, and switches the link with one
`rename(2)`, so a reader that resolved the link sees one whole version and
never waits. Writers (the poller, the `clone-update` command) take a per-repo
lock directory under `.locks` first; a lock older than 15 minutes is taken for
left over by a dead writer. A retired version is deleted only after 10
minutes and never while an index run is going (`gcVersions`, at most once a
minute; without the poller `startFreshness` runs it on a timer). The file
tools resolve a clone folder to its real directory once per call, so one call
reads one version.

**Merge poller** (`CODE_SEARCH_MERGE_POLL_SECONDS=<n>`, needs
`CODE_SEARCH_FRESH_CLONES=1`; with the poll setting alone a warning is logged
and it stays off; `fresh/poller.ts`, `fresh/github-graphql.ts`). For each org in
`INDEX_ORGS` (comma-separated), every `n` seconds:

1. List the org's repos and their default-branch commit with GitHub's GraphQL
   API (100 repos per page, up to 60 pages a cycle, 0.5 s between pages).
   Archived, empty and branchless repos are skipped; a listed repo with no
   clone is left to the external repo sync (`pending_sync`).
2. For each clone whose HEAD differs (at most 50 per org and cycle, 4 fetches
   at a time), under the repo's lock and only if HEAD is still what was
   compared: build and switch to the new version.
3. With `CODE_SEARCH_ZOEKT_INDEX_DIR` set, re-index that repo with
   `zoekt-git-index` (2 at a time) and wait until the web server lists the new
   commit, so grep serves it.
4. Mark the semantic index dirty (`IndexScheduler.markDirty`).

*GraphQL budget:* each listing reads GitHub's `rateLimit` and the poller
keeps its own per-window cost. A cycle stops paging once the poller has spent
15% of the window's GraphQL limit; after a cycle the org pauses until the
window resets when that share is spent, less than 10% of the limit remains, or
less than three listings' worth remains, and the interval doubles (at under
half remaining) or quadruples (under a quarter). Failures back off from 2
minutes up to 30, doubling; a rate-limit answer pauses the org until GitHub's
reset, a secondary-limit answer waits its `retry-after` plus the back-off.
Credentials come from `github/credentials.ts` (§7.9). The poller registers `poller_cycles_total`, `poller_swaps_total` and
`poller_visible_seconds` (merge to grep serving it) on first use; in a cluster
the primary sends their text in `csm:state` and the workers serve it on
`/metrics`. Its state is the `freshness` block of `/status` and
`/admin/api/status`: `enabled`, `intervalS`, per-org `lastOkAt`, `failures`,
`nextAt`, `pointsUsed`, `limit`, `remaining`, plus `queued`, `lastSwapAt` and
`versionsOnDisk`. It acts only on repos it sees listed: created, deleted and
renamed repos are the external sync's.

**Index on change** (`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES=<n>`,
`fresh/scheduler.ts`, independent of the flag above). `IndexScheduler` ticks
every 15 s and starts an index run (`trackedIndex`, label `index-on-change`)
when a clone changed since the last run started ("dirty"), the index is
ready, no run is going, `n` minutes passed since its last start, and
`CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S` seconds (default `n` minutes)
passed since the server became ready. Any run start clears dirty (a
`POST /index` included); a clone swap during a run sets it again, and so does
a failed run, so a change is never lost. A run that loses the race to
another one (409) does not count as a start. With the side index on, a run
also starts when a fold-in is due (§3.7).

### 3.7 Side index (`CODE_SEARCH_SIDE_INDEX=1`)

Lets an index run touch only what changed instead of rewriting the big vector
table. Implemented in knowledge-core (`src/side-index/`, read by
`sideIndexOn()`); this package wires it to the server.

In knowledge-core:

- **Write path.** A run writes the changed repos' chunks into a small
  `chunks_side` table and deletes their old rows from `chunks` (Lance deletion
  vectors), never rewriting `chunks`'s indexes. Every write lands in table
  versions that no reader opens until one atomic **manifest** publish names
  them, after a read-back check. The first run with the flag on bootstraps the
  manifest; until it exists readers read the latest `chunks` as with the flag
  off.
- **Read path.** A request opens one snapshot: the two tables at exactly the
  versions the manifest pins, read through a merging executor (vector hits by
  distance, text hits by score; BM25 scores are recomputed with the combined
  statistics of both tables so side rows rank as they will after a fold-in).
  With a search host, the host keeps the current and the previous snapshot by
  generation; a request for a snapshot it dropped gets `snapshot-gone` and the
  worker rebinds and retries.
- **Fold-in.** A run moves the side rows into `chunks` (and runs the vector
  index maintenance) when one is due: inside the fold window
  (`CODE_SEARCH_FOLD_WINDOW`, UTC `HH:MM-HH:MM`, default `21:00-01:00`) once
  the side has rows, or main's deleted rows reach 5% of its live rows; or when
  the side reaches `CODE_SEARCH_SIDE_MAX_ROWS` rows (default 10,000; with
  `CODE_SEARCH_FOLD_SIZE_TRIGGER=0` only inside the window). Retrains and
  `nprobes` recalibration run only inside `CODE_SEARCH_FOLD_HEAVY_WINDOW`
  (default: the fold window). A fold-in or main prune starts only when the
  filesystem has free space for it (`CODE_SEARCH_FOLD_DISK_FACTOR` copies of
  the live index, default 2, plus 10%); otherwise it is skipped and recorded
  (`lastSkip`), and readers keep serving main + side.
- **Quarantine.** A repo whose rows fail the pre-publish check is left out of
  the publish and stays at its last published rows and commit; every other
  repo publishes. A run may newly quarantine at most max(5, 2% of the repos it
  changes); more is a systemic failure and keeps the all-or-nothing rule.

In this package:

- **Fold-in scheduling.** `startFreshness` passes
  `sideIndexFoldDue(project, config)` to the `IndexScheduler` as `foldDue`, so
  a run starts when a fold-in or a main prune is due, or no manifest exists
  yet, even if no clone changed (§3.6).
- **Status.** `GET /admin/api/status` (only that route) adds a `sideIndex`
  block from `sideIndexStatus`: manifest generation, side and main row counts,
  the windows and whether now is inside them, the next window, why a fold-in
  is due, retrain / calibration due, the last skipped step, and the
  quarantine list.
- **Quarantine surfaces** (`tools/quarantine.ts:quarantinedOrNull`, which
  answers `null`, logged once, when the manifest cannot be read, so it never
  fails the caller): gauge `code_search_side_quarantined_repos{project}`
  (alert on > 0; left unset when unknown), an extra section of `index_status`
  (repo, how long stale, commit held, failed runs, reason), a `Note: results
  from <repo> may be stale` line on search results that include such a repo
  (`staleNotes`), and the run's `failures` entry (§3.4).
- **Commits for links.** Permalinks (§7.9) name the commit of the snapshot the
  retriever reads; the graph tools use the commit the system graph holds
  (`graphCommits`), so a link names the commit its row was built from.

## 4. HTTP transport (`src/transports/http-transport.ts`)

`startHttpTransport(opts)` opens a `node:http` server listening on
`config.port` / `config.host`. Serving is stateless: one
`createMcpHandler` (SDK v2) instance serves every `/mcp` request —
modern (2026-07-28) envelope traffic on a per-request micro-transport,
2025-era clients via the stateless legacy fallback. Each exchange gets
its own `mcpServer = await createMcpServer()`; no session ids, no TTL.
The port is bound before `startHttpTransport` resolves; a listen error
(e.g. `EADDRINUSE`) rejects it.

Routes:

| Method + path | Auth | Handler |
|---|---|---|
| `GET /health` | none | `getHealth()` |
| `GET /status` | none | `getStatus()` (live indexing telemetry, `workers`, `searchHost`, `freshness`) |
| `GET /version` | none | name, version (package.json), node, platform |
| `GET /ready` | none | 200 once `indexReady`, else 503 |
| `GET /metrics` | none | awaits `collectMetrics()`, renders the Prometheus registry |
| `GET /admin/api/status` | yes when `authEnabled` | `getStatus()` + `getAdminStatus()` (the `sideIndex` block, §3.7) + version + uptime |
| `POST /index` | yes when `authEnabled` | body ≤ 64 KiB (else 413) parsed as `{ path, project?, force? }` (invalid JSON / no `path` → 400), then `onIndex(body)`; an `HttpError` thrown by it sets the status |
| `POST /mcp` | yes when `authEnabled`, then `authorize(identity)` | stateless exchange via `createMcpHandler` (both eras) |
| `GET /mcp` / `DELETE /mcp` | yes when `authEnabled` | 405 (legacy session verbs — no sessions exist) |
| anything else | — | 404 |

Every response carries an `X-Request-ID` header (8-char UUID slice).

`POST /index` (`server.ts:runAdminIndex`) re-indexes the served project
only: `project` defaults to it, a different `project` → 400 (the server
never switches projects); a missing `path` dir → 400; an index already
running → 409. On success `path` becomes the project's directory for
scheduled reindexes, and the response's `crossRepoEdges` is read from the
stats rollup (the embed stage's own result doesn't carry it).

`authorize` (`server.ts:createProjectAuthorizer`) applies the project registry
entry of the served project, if `<dataDir>/projects/<project>/project.yaml`
exists (read once at boot): identity scopes must match the project's
`scopes` (`projectAccessAllowed`, else 403) and requests per `(identity,
project)` are capped at `quotas.max_queries_per_minute` (sliding window,
429 + `Retry-After`). The entry's `repos`, cost ceilings and any `config:`
block are not enforced.

`/metrics` gauges (`server.ts:collectIndexMetrics`, run per scrape from
the writer's blobs, so cluster workers report the writer's index):
`code_search_index_age_seconds{project}` (seconds since the last
successful index — the newer of the stats rollup's `lastIndexed` and this
process's own last success), `code_search_index_chunks_total{project,repo}`,
the two `code_search_vector_index_*` gauges and, with the side index on,
`code_search_side_quarantined_repos{project}`. The collector clears these
gauges each scrape, so a vanished blob drops its series. With a search host
(§3.2.2) the scrape also sets, from the state the primary last sent:
`code_search_search_host_up`, `_restarts`, `_in_flight`, `_queued`,
`_queue_wait_seconds{quantile="0.5"|"0.95"}`, `_cache_bytes` and
`_rss_bytes` (registered only when a host runs). Every tool call also counts
in `code_search_queries_total{mode, outcome}` and
`code_search_query_duration_seconds{mode}` (`mode` is the tool name for the
file tools, `grep_code` and `list_commits`; ref-cache leases count as
`mode="ref_cache"`).

## 5. Auth middleware (`src/middleware/auth.ts`)

```
createAuthMiddleware(config, { rateLimiter? }) → async authenticate(req, res): AuthIdentity | null
```

Creating it throws for `jwt` mode without `authJwtSecret`, so the server
refuses to start (clear error) instead of answering 500.

Branches on `config.authMode`:

- `'none'` → returns `{ mode: 'anonymous', subject: 'anonymous',
  scopes: ['*'] }` immediately (no rate limit).
- Missing `Authorization: Bearer ...` header → 401.
- `'api-key'` → `safeCompare` (timing-safe `timingSafeEqual`) against
  every entry in `config.authApiKeys`. Subject = `key:<sha256(key)[0:16]>`
  (distinct per full key; the key itself is never logged). Scopes `['*']`.
- `'jwt'` → `verifyJwt(token, secret, issuer)`:
  - HS256 only; signature via `createHmac` + `timingSafeEqual`.
  - `exp` required (a token without it is refused) and must be in the future.
  - `nbf`, when present, must not be in the future.
  - `iss` must equal `config.authJwtIssuer`.
  - Scopes = the space-separated `scope` claim; no claim → no scopes.

Rate limit (`middleware/rate-limit.ts`): a sliding window — a request is
admitted when fewer than `config.rateLimitPerMinute` requests of the same
subject were admitted in the preceding 60 s (timestamp log per key, no
fixed-window boundary burst). 429 responses carry `Retry-After` (seconds
until the oldest admitted request leaves the window). The same
`SlidingWindow` backs the per-(identity, project) quota. In cluster mode
the limiter is the primary's (§3.2.1), so limits are per server.

## 6. Remote proxy (`src/transports/remote-proxy.ts`)

`startRemoteProxy({ serverUrl, apiKey })`:

1. `RemoteConnection` instance pinned to `serverUrl` + `apiKey`.
2. `await remote.health()` — best-effort warm-up; logs warning on
   failure but starts anyway.
3. `await remote.initialize()` — an MCP `initialize` round trip used as a
   startup credentials / reachability check (logged; nothing is retried).
4. Creates a local stdio MCP `Server` forwarding `tools/list`,
   `tools/call` (`{ name, arguments }`), `resources/list`,
   `resources/templates/list`, `resources/read`.
5. `await server.connect(new StdioServerTransport())`.

`RemoteConnection.request(method, params)`:

- `POST <serverUrl>/mcp` with a JSON-RPC body (fresh id per request).
  The remote is stateless — no session header is sent or kept.
- Headers: `Content-Type`, `Accept: application/json,
  text/event-stream`, `Authorization: Bearer <apiKey>` (if set).
- `text/event-stream` bodies are parsed event by event (`data:` lines of
  an event joined) and the message whose `id` matches the request is the
  reply — notifications and other ids are skipped.
- An HTTP error, an unreachable remote, a missing reply, or a JSON-RPC
  `error` reply throws `ProtocolError`, which the local server returns to
  the client as a JSON-RPC error (codes of remote errors are kept).

## 7. Tools (`src/tools/`)

17 tools are always listed (4 search, 10 graph, 2 profile, 1 index). With
`CODE_SEARCH_FILE_TOOLS=1` four more are listed and served — `read_file`,
`list_tree`, `grep_code`, `list_commits` — and three existing tools gain
optional arguments (`languages` and `paths` on the search tools, `sort` and
`direction` on `list_repos`). The new arguments are always accepted and
validated; with the flag off they are only left out of the listed schemas.

Pattern per file: `register<X>Tools()` + `handle<X>Tool(name, args,
ctx) → result | null`. The `null` return = "not my tool", lets the
server.ts dispatcher try the next handler.

Every handler first runs `validateArgs(inputSchema, args)`
(`tools/validate.ts`) against the tool's own descriptor — required args,
types, enums, integer `minimum` / `maximum`, `minLength` (non-blank
strings) — so the advertised schema and the accepted input can't drift.
A bad argument, or any thrown error, returns `isError: true` with the
reason (`toolError`).

### 7.1 Search (`tools/search.ts`)

| Tool | Mode passed to retriever |
|---|---|
| `search_code` | `'vector+bm25+graph'` (full pipeline) |
| `search_semantic` | `'vector'` (single-source) |
| `search_exact` | `'bm25'` (single-source) |

The three search tools (`query`, `maxResults` ≥ 1, `repos` — an array,
one name, or a comma-separated string, coerced to a list; one naming no
repo is an error; and the filters below):

1. Guard on `ctx.indexReady` — except `search_exact`: BM25 needs no
   embedder, so it serves whatever the index holds.
2. `retriever = await getRetriever(ctx.projectName)` (knowledge-core).
3. `retriever.retrieve(query, { maxChunks: maxResults ?? 10,
   maxTokens: maxResults × 4000, repoFilter: repos, filter, mode })`.
4. Format chunks as markdown with score, source, a GitHub permalink (§7.9;
   only for clones of a GitHub repo) and the language fence, then any
   `Note:` lines (filter notes, stale-repo notes from the side index, §3.7).
5. Record `metrics.queriesTotal{mode, outcome}`, `queryDuration{mode}`
   and, on failure, `errors{kind: 'search'}` — the same labels
   `InProcessBackend` uses (`mode` = `hybrid` / `vector` / `bm25`).

**Filters** (`tools/search-filters.ts`): `languages` (names or aliases,
case-insensitive, an array or a comma-separated string, using Zoekt's language
names so `grep_code` takes the same values) and `paths` (globs relative to the
repo root, §7.6) become one SQL predicate on the chunk table. Chunks carry a
lower-case `language` from the file extension, so only the languages the
indexer knows can be filtered: Go, TypeScript, TSX, JavaScript, Python, PHP,
Java, Rust, Shell, YAML, HCL, TOML, plus Dockerfile, Makefile and Jenkinsfile
(Groovy) by file name. An unknown language is ignored with a note; a filter
that names no indexed language answers with an empty-result text that says
which languages the index holds.

`get_code_snippet` is the exception — it never embeds, so it works in
BM25-only / lite mode. Parses `id="repo::file::entity"` (or
`repo`/`file`/`entity` fields), looks the entity up in the vector store
(indexed lookup), falls back to streaming the repo's chunk file, and
returns the source for that entity, with a permalink.

### 7.2 Graph (`tools/graph.ts`, `tools/graph-links.ts`)

The system-graph tools query knowledge-core's `GraphStore`
(`getGraphStore` → `system_graph.sqlite`, JSON fallback for older
indexes) by slice, never loading the whole graph. `store.resolveNodes(name,
repo?, fuzzy?, limit?)` resolves a symbol to node keys — exact by default (full key,
`label`, or a `::name` key suffix; case-sensitive, no wildcards; index
lookups on SQLite), so a full
`repo::file::entity` id works; `fuzzy:true` = case-insensitive substring of
symbol labels (files and cross-repo endpoints skipped; read from the
store's trigram index, a bounded scan on files written before it).
`graph.ts:resolveKeys` caps a fuzzy name at `FUZZY_MATCH_CAP` (200) start
nodes, in the store's order — past that the answer adds "matched more than
200 symbols — be more specific" — and a term under 3 characters is matched
exactly, with a note, so resolution can't flood the traversal or the
answer. Traversal tools take
`relations` (`calls` default; `imports`, `uses`, `type-ref`, `inherits`,
`all`) and pass the edge types to the store, so imports, type references
and inheritance are never reported as calls.

| Tool | Reads | What it computes |
|---|---|---|
| `get_repo_graph` | `<repo>/graph.json` | node / edge counts (edges by type) + first `limit` entities and non-`contains` edges; unknown repo → `isError` |
| `get_cross_repo_edges` | `GraphStore` | `crossRepoEdges(repo?, 50)` — edges between repos plus same-repo `workspace-dep` edges (own section), each with its `evidence`; shared-resource types shown `↔` |
| `find_callers` | `GraphStore` | `resolveNodes` → `callers(keys, 30, types)` grouped by relation; when none, names the other relations present |
| `find_dependencies` | `GraphStore` | same, `dependencies(keys, 30, types)` |
| `impact_analysis` | `GraphStore` | scope = `nodesInFiles(repo, [file], entity?)` (`entity` may be a full id) → `dependents` hop by hop up to `depth` (default 2, max 5; ≤ 1000 edges kept, ≤ 50k counted per hop — `N+` when capped); with `entity`, the file's `external` (cross-repo endpoint) nodes join the scope and their dependents are marked `[file-level]`; no nodes for the file → `isError` |
| `trace_path` | `GraphStore` | level-by-level BFS over `neighborEdges(frontier, direction, types, limit)` (`confidence ≥ 0.7`, unweighted, one query per ≤ 400 keys); with `to`, bidirectional (smaller frontier first) shortest path (≥ 1 hop), else the reachable tree (≤`maxDepth` ≤ 10, cap 50) |
| `search_graph` | `GraphStore` | `searchNodes`: name = case-insensitive regex over symbol labels (invalid → `isError`; a plain substring of 3+ ASCII characters is narrowed through the trigram index first), type / file / repo filters; rank by non-`contains` degree; top `limit` |
| `find_dead_code` | `<repo>/graph.json` + indexed chunk text | entity nodes (function/method/class/…) with zero non-`contains` in-degree whose name doesn't occur again in their own file (vector store `getChunksByFile`, 8 files at a time, else the repo's chunk file) |
| `detect_changes` | git + `GraphStore` + `<repo>/index_meta.json` | `getAllChanges(repoPath, baseSha)`; added / deleted files → every node; modified files → entities whose range at the base overlaps a `git diff -U0` old-side hunk (ranges run from each entity's declaration line in `git show base:file` to the next declaration; an entity whose declaration isn't found is kept) + module node when a hunk falls outside every range + the file's endpoints (`[file-level]`) → one hop of `dependents` (same caps as `impact_analysis`; skipped, with a note, when the affected nodes alone exceed the budget) |
| `get_architecture` | `PROJECT_GRAPH.json` / `PROJECT_SUMMARY.md` / profiles | renders the CLI-generated project graph; degrades to profiles, then to a "no data" hint |

`dependents` follows edges into the scope plus shared-resource cross-repo
edges (`SYMMETRIC_EDGE_TYPES`: topics, tables, Redis keys, buckets, shared
types / constants / env vars / npm deps) out of it, so both sides of a
shared topic see each other.

Traversal budget (`TraversalBudget` in `tools/graph.ts`): store queries are
synchronous on the event loop, so every multi-hop traversal (`trace_path`,
`impact_analysis` and `detect_changes` hops) stops at 50k discovered nodes
(`TRAVERSAL_MAX_NODES`, which also caps the rows of one neighbour query or
one hop of dependents) or 1 s of wall clock (`TRAVERSAL_BUDGET_MS`, checked
before every query). The answer then says so: `trace_path` reports "found
within the traversal budget (explored N nodes, depth D of M …)" instead of
"No path"; a capped dependents count reads `N+`; a hop cut off by the clock
is named.

**Links.** Graph answers carry a GitHub link after each node, edge or file
they name (`graph-links.ts:nodeLinks` / `linksFor`), when the clone root has a
GitHub clone of that repo. A graph node has no line numbers, so a link points
at the file, at the commit the graph was built from (the commit the repo was
last indexed at; with the side index on, the graph's own commit), else the
clone's HEAD. A file the index has not seen yet (added in `detect_changes`) is
linked at HEAD. Links never fail a tool: on any error the answer has none.

Node id convention: `<repo>::<filePath>::<entity>`, class members `<repo>::<filePath>::<Class>.<member>` (matches AST graph
builder's namespacing). `get_architecture` reads `PROJECT_GRAPH.json` /
`PROJECT_SUMMARY.md` through the project's blob store (`getBlobStore`),
not knowledge-core's `ANVIL_HOME`-based loaders.

### 7.3 Profile (`tools/profile.ts`)

| Tool | Source |
|---|---|
| `list_repos` | the clones under the clone root, each with its profile (`loadProfilesByRepo`); the profiles alone when no clone root exists |
| `get_repo_profile` | `loadProfile(project, repo)` |

`list_repos` returns 100 repos per page (`limit`, `offset`), narrowed by
`query` (every word, case-insensitive, over name, role, domain, description
and `org/repo`), and names the next page's offset: the whole org-scale list is
far over an agent's tool-result limit. Default order is by name. `sort`
(`name` | `pushed`) and `direction` (`asc` | `desc`; default `asc` for name,
`desc` for pushed) reorder it. `pushed` uses the repo's last push time from
`.repo-meta.tsv` in the clone root (a tab-separated file — folder, `owner/repo`,
pushedAt — written by the external repo sync, cached by mtime) and, for a
repo with no push time there, its HEAD's commit time from git (the answer says
how many used that fallback). Each row ends with the GitHub `org/repo`, the
default branch, the short commit, the push time and the repo's URL when the
clone is of a GitHub repo. A clone with no profile shows its language; when
nothing is profiled the list is titled `not yet profiled`.
`get_repo_profile` adds links for entry points the graph knows as source
files. A repo without a profile gets a text saying profiles are written during
indexing and only when an LLM is configured.

### 7.4 Index (`tools/index-tools.ts`)

| Tool | Source |
|---|---|
| `index_status` | `KnowledgeIndexer.getStats(project)` + the quarantine list (§3.7) |

It reports chunk count, embedding provider, last indexed time, a one-line
summary of the vector index (type, partitions, training age and rows added
since, unindexed rows, `nprobes` and its measured recall) and chunks per repo.
It does not show the run history; that is the `indexing` block of `/status`
(§3.4).

### 7.5 File tools (`tools/files.ts`; `CODE_SEARCH_FILE_TOOLS=1`)

`read_file` and `list_tree` read the clone root directly, not the index. The
root is `CODE_SEARCH_SOURCES_DIR`, else the directory the last index run read
(`sourcesRoot`); with neither the tools say no sources are configured.

- **Repo argument** (`resolveRepo`): a folder name, repo name, `org/name` or
  `host/org/name`, case-insensitive, with scheme and `.git` dropped. A clone's
  identity comes from its `origin` URL, else from an `<org>__<repo>` folder
  name, else the folder (org unknown, which answers its bare name only). A bare
  name held by two orgs is "ambiguous" for these tools and names each; an
  unknown name lists close matches.
- **Safety.** A path never leaves its repo; `.git` is never listed or served;
  symlinks are never followed (a symlink reads as its target path, and one
  pointing outside the repo is refused); a clone folder that resolves outside
  the clone root is refused.
- **`read_file`**: line-numbered, 1-based `startLine` / `endLine`, at most 2,000
  lines and 200,000 bytes per call; the header gives the language, total lines,
  range shown and the next `startLine` (and a `startByte` to continue inside a
  line longer than one call). A file with a NUL byte is refused as binary.
- **`list_tree`**: breadth-first to `depth` (1–10, default 1), directories
  first, one path per line indented by depth, `maxEntries` (default 1,000, max
  10,000) and 200,000 characters at most, with a truncation notice.
- **Limits** (`FILE_LIMITS`): 10 s per call, 8 calls at once per process, 64
  waiting, then "busy". A queued call that is cancelled leaves the queue.
- **`ref`**: both tools take a branch, tag or commit (§7.8); the answer starts
  with a `Note:` saying which commit it served.

### 7.6 `grep_code` (`tools/grep.ts`, `src/zoekt/`; `CODE_SEARCH_FILE_TOOLS=1`)

Exact literal and RE2 regex search over every line of the indexed repos, on
`zoekt-webserver` (an external process that indexes the clone root with
`zoekt-git-index`; `scripts/build-zoekt.sh` builds both binaries). It answers a
clear error while `CODE_SEARCH_ZOEKT_INDEX_DIR` is unset.

- **Engine** (`src/zoekt/`): a hand-written protobuf codec (`proto.ts`, with the
  vendored `.proto` files under `protos/`) and a `@grpc/grpc-js` client
  (`client.ts`) for `zoekt.webserver.v1.WebserverService` `Search` and `List`.
  `query.ts` turns the arguments into a structured Zoekt query (never a query
  string, which Zoekt's parser would rewrite); `glob.ts` turns path globs
  (`*`, `?`, `**`, `[..]`, `{a,b}`, `\` escape) into RE2 on file names;
  `languages.ts` / `languages-data.ts` map names and aliases to Zoekt's
  language names; `result.ts` orders the files (Zoekt's score, repo, path) and
  fits them into `maxResults` and `maxTokens`; `errors.ts` holds the coded
  `GrepError`s.
- **Arguments**: `pattern` (required, searched exactly as given), `regex`,
  `caseSensitive` (also applies to paths), `repos`, `languages`, `paths`,
  `ref` (needs `repos`, at most 10 repos), `mode` (`lines` | `files`),
  `contextLines` (0–5), `maxResults` (default 50, max 500) and `maxTokens`
  (default 10,000, 1,000–50,000).
- **Limits.** *Match cap:* totals are exact up to
  `CODE_SEARCH_GREP_MAX_MATCHES` (default 1,000,000); above it Zoekt stops
  counting, the header says "more than N matches", and the files shown are a
  labelled sample. Between 100,000 matches and the cap the files shown are the
  first by repo and path, not the most relevant. *Reply limit:* a Zoekt answer
  over `CODE_SEARCH_GREP_MAX_REPLY_BYTES` (default 128 MiB) is refused from its
  length prefix, unread; when only very long lines (minified code) exceed it,
  the answer falls back to the first files that fit and says so. *Time:*
  `CODE_SEARCH_GREP_TIMEOUT_MS` (default 10,000) for the whole call, queue wait
  included. *Concurrency gate:* `CODE_SEARCH_GREP_CONCURRENCY` (default 4)
  searches at once and 16 waiting, then "busy"; separate from the search
  host's vector-query slots, and pool-wide in a cluster (§3.2.1). Lines over
  300 characters are cut.
- **Answer**: Markdown — totals first, a `truncated:` line, `Note:` lines
  (unknown languages, unknown repos, clones with no files checked out, ref
  notes), then each file with its permalink (§7.9), match count and lines; in
  `lines` mode a symbol line (from the graph) is shown before a match when the
  index is ready (not at a `ref`).
- **Repo names** resolve as for the file tools, except that a bare name held
  by two orgs searches both.
- **Refs.** With `ref`, each repo's checkout is leased from the ref cache
  (§7.8) first, then searched on a second `zoekt-webserver`
  (`CODE_SEARCH_REF_ZOEKT_ADDR`, default `127.0.0.1:6071`) that serves the ref
  cache's shards; a repo whose ref is its default branch is searched as a
  checkout of its HEAD in the same call. The main web server is
  `CODE_SEARCH_ZOEKT_ADDR` (default `127.0.0.1:6070`).
- **Fresh clones.** With `CODE_SEARCH_FRESH_CLONES=1` an answer holding files
  of one repo at two commits (Zoekt replaces a multi-shard repo's shards one at
  a time) is searched again, up to twice, 300 ms apart; if it is still mixed
  the call fails with "was being updated during the search; retry".

### 7.7 `list_commits` (`tools/commits.ts`; `CODE_SEARCH_FILE_TOOLS=1`)

The commit history of a repo from GitHub, live: the clones are shallow, so
history is never read from disk. `since`, `until`, `path` and `ref` are sent
to GitHub; `author` and `query` (which GitHub cannot filter by) are matched
here over the newest 1,000 commits of the range. `since` / `until` take ISO
8601 or relative forms (`30 days ago`, `yesterday`, `last week`; UTC without
a zone). `page` ≤ 1000, `perPage` ≤ 100. Each row is the 12-character commit,
its UTC date, the author and the first line of the message. Pages are cached
for 60 s (200 pages); a call has 20 s. The repo must be a clone of a GitHub
repo.

### 7.8 Ref cache (`ref-cache.ts`, `ref-pool.ts`)

Serves `ref` arguments: a branch, tag or commit of a repo other than the
clone's default branch, fetched from GitHub on first use and kept for a while.
`refStore()` returns the process's cache, or in a cluster worker a
`WorkerRefStore` that leases from the primary's (§3.2.1).

`acquire({ root, folder, ref, index })` returns a **lease** on one of:

- `{ kind: 'default' }` — the ref is the clone's default branch, `HEAD`, or a
  prefix of the clone's HEAD commit: served from the clone and the main index,
  no network, no git.
- `{ kind: 'tree' }` — a standalone depth-1 checkout at
  `<dir>/trees/<folder>@<sha40>` (an ordinary git checkout, so `read_file` and
  `list_tree` run on it unchanged) and, with `index: true` and Zoekt on, a
  Zoekt shard in `<dir>/zoekt` that the ref web server lists as
  `<folder>@<sha40>`.

Rules (`REF_LIMITS`): the ref grammar is checked first (no option-like or
revision-expression names); a branch or tag is resolved to a SHA through the
GitHub REST API and remembered for 5 minutes (an unknown ref for 1 minute; a
full SHA needs no call); git only ever receives a validated 40-hex SHA. A fetch
runs `git init` / `fetch --depth=1` / `checkout` under `nice`, with a 5-minute
timeout, 2 fetches at once pool-wide and 16 waiting, then "busy". A call waits
up to 60 s for a first fetch, then answers "still fetching" while the fetch
carries on. A fetch is refused when the cache's disk has less than 5 GiB free.
A leased entry is never evicted (a lease not released in 15 minutes is
dropped); every 10 minutes, and after a fetch, unleased entries unused for 24
hours are removed, then the least recently used while the total is over
`CODE_SEARCH_REF_CACHE_MAX_BYTES` (default 5 GiB). Start-up wipes what a
previous run left. With `CODE_SEARCH_REF_CACHE_DIR` unset there is no cache
and only default-branch refs are served (`no_cache`). Errors are coded
(`RefError`: `invalid_ref`, `unknown_ref`, `no_credentials`, `repo_not_visible`,
`fetch_failed`, `busy`, `still_fetching`, `disk_low`, …) and the tool prefixes
its own name. Nothing returns or logs a token (`scrub`).

### 7.9 GitHub access and permalinks (`github/`, `repo-identity.ts`)

- **Credentials** (`github/credentials.ts:credentialsFromEnv`, shared by
  `list_commits`, the ref cache and the poller through `github/shared.ts`):
  an installation token of a GitHub App (`GITHUB_APP_ID`,
  `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`; minted per org,
  cached, minted again 10 minutes before expiry; an org without an
  installation falls back to the default installation's token), else a static
  `GITHUB_TOKEN`, else the contents of the file `GITHUB_TOKEN_FILE` (read at
  each use), else none. `GITHUB_API_URL` and `GITHUB_SERVER_URL` point it at
  another GitHub host. These variables are read from the process environment,
  not from the config file.
- **Client** (`github/client.ts:GitHubClient`): `resolveRef`, `listCommitsPage`
  and `graphql`, with one retry after a 5xx or network error, a 20 s timeout,
  coded errors (`rate_limited`, `secondary_rate_limited`, `budget`, …) and a
  rule that it stops calling when fewer than 500 calls remain in the hourly
  budget, keeping that for the repo sync. REST and GraphQL are tracked as
  separate rate-limit buckets.
- **Identity and permalinks** (`repo-identity.ts`): `repoIdentity(root, folder)`
  reads a clone's `origin` URL, HEAD commit and default branch straight from
  `.git` (no git process; works on a read-only mount), cached by file stamps.
  Only `github.com` origins count. `permalink(id, path, startLine, endLine,
  commit)` builds `https://github.com/<org>/<repo>/blob/<commit>/<path>#L<a>-L<b>`
  (`?plain=1` for rendered formats such as Markdown); `treeLink` and
  `repoLink` do the same for directories and the repo. Search results, grep
  files, graph answers and `list_repos` rows use them, at the commit the repo
  was last indexed at, else the clone's HEAD (`tools/indexed-commit.ts`).
- `git-exec.ts` runs the writers' git and `zoekt-git-index` processes (ref
  cache, poller, `clone-update`): `nice -n 10`, no shell, its own process
  group, no user git config, no prompt, the auth header only for an https
  server; `fs-retry.ts` retries `EINVAL` on reads of a link being switched.

## 8. Resources (`src/resources/resources.ts`)

| URI | Source |
|---|---|
| `code-search://repos` | `loadAllProfiles(project)` JSON |
| `code-search://system-graph` | `GraphStore` — bounded overview (top nodes by degree, cross-repo edges, totals) |
| `code-search://repo/{name}/profile` | dynamic; `loadProfile(project, name)` JSON |
| `code-search://repo/{name}/graph` | dynamic; `<KB>/<repo>/graph.json` |

`registerResources(ctx)` lists the two static URIs (`resources/list`);
`registerResourceTemplates()` advertises the two dynamic ones
(`resources/templates/list`), which `handleResource(uri, ctx)` matches by
regex. Unknown URIs return `text/plain "Unknown resource: <uri>"`.

## 9. Sources (`src/sources/`)

### 9.1 `local-path.ts:discoverLocalRepos(dir)`

- If `<dir>/.git` exists → single repo (`name = basename(dir)`).
- Else scan subdirs (skip `node_modules`, `dist`, `.next`, `build`,
  `__pycache__`, `.venv`, `vendor`, `target`, `.git`, dotfiles); each
  with `.git` becomes a repo entry.
- `detectLanguage`: `go.mod` → `go`, `Cargo.toml` → `rust`, `pom.xml` /
  `build.gradle` → `java`, `composer.json` → `php`, `pyproject.toml` /
  `setup.py` → `python`, `package.json + tsconfig.json` → `typescript`,
  `package.json` → `javascript`, else `unknown`.

(Same logic as `@anvil/knowledge-core`'s `discoverRepos`. Kept here for
the GitHub-org workflow path that doesn't go through knowledge-core's
facade.)

### 9.2 `github-org.ts:cloneOrUpdateOrg(org, opts?)`

- Lists repos via `gh repo list <org> --json` (preferred) or GitHub
  API (fallback when `gh` not on PATH; requires `GITHUB_TOKEN`).
- Pattern filter (glob).
- Clones into `<workspacePath>/<repo-name>` (default
  `~/.code-search/<org>/`); updates existing clones via `git pull`.
- Returns `{ name, path, language }[]` shape compatible with
  `discoverRepos`.

## 10. Config (`src/core/config.ts`, `src/core/env-config.ts`)

`resolveCodeSearchConfig({ cli?, workspaceDir?, configPath? })` merges
`DEFAULTS` → `~/.code-search/config.yaml` → `<workspaceDir>/.code-search.yaml`
→ `CODE_SEARCH_*` env → CLI patch, then: binds `0.0.0.0` when auth is on
and no layer set a host, normalises the reindex interval (§3.5), makes
`storage.dataDir` absolute, and bridges `CODE_SEARCH_LLM_*` → `ANVIL_LLM_*`.
`exportDataDir(cfg)` sets `CODE_SEARCH_DATA_DIR` for knowledge-core (its
only data-dir input); the default `storage.dataDir` is knowledge-core's own
fallback (`$ANVIL_HOME/knowledge-base`, else `~/.anvil/knowledge-base`).
`printConfig` redacts secret-named keys (password / secret / token /
authorization / api key / credential, any depth), every OTEL header value,
and credentials inside URIs (`scheme://user:***@`).

`loadServerConfig({ cli?, workspaceDir? })` (back-compat shim) returns the
flat `ServerConfig` + `__unified`, cached in a module-level `_config` (the
first caller, `src/index.ts`, passes the CLI patch); `resetServerConfig()`
clears it for tests.

The storage backends (`storage.backends`, from YAML or `CODE_SEARCH_STORAGE_*`)
are passed to knowledge-core verbatim. The blob backend is `fs` (default) or
`mongo`; `s3` is accepted by the config type but throws "not implemented".

`CODE_SEARCH_*` env var surface (the first block goes through the config
resolver; the feature switches below it are read directly from the process
environment where they are used):

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `3100` | parsed int |
| `HOST` | `127.0.0.1` if auth=none else `0.0.0.0` | |
| `TRANSPORT` | `stdio` | `stdio` / `streamable-http` (`--serve` forces the latter; `sse` is an error) |
| `DATA_DIR` | `~/.anvil/knowledge-base` | KB root; daemon sockets / pid files and the project registry live under it too |
| `EMBEDDING_PROVIDER` | `auto` | |
| `EMBEDDING_MODEL` | — | |
| `EMBEDDING_DIMENSIONS` | `1024` | |
| `EMBEDDING_API_KEY` | — | bridged below |
| `EMBEDDING_BASE_URL` | — | |
| `OLLAMA_HOST` | `http://localhost:11434` | also exported via `process.env` |
| `RERANKER_PROVIDER` | `ollama` | |
| `RERANKER_MODEL` / `RERANKER_API_KEY` / `RERANKER_BASE_URL` | — | |
| `GITHUB_TOKEN` | falls back to `process.env.GITHUB_TOKEN` | `config.github.token`, used by `cloneOrUpdateOrg`; the GitHub client reads `GITHUB_*` itself (§7.9) |
| `AUTH_MODE` | `none` | |
| `AUTH_API_KEYS` | `''` | comma-separated, trimmed |
| `AUTH_JWT_SECRET` | — | required for `jwt` mode (startup fails without it) |
| `AUTH_JWT_ISSUER` | `code-search-mcp` | |
| `RATE_LIMIT_PER_MINUTE` | `100` | per identity, sliding window, per server |
| `REINDEX_INTERVAL` | `0` | see §3.5 |
| `AUTO_INDEX` | `true` | parsed, never consulted by the server (§3.2) |
| `STRUCTURED_LOGS` | off | JSON log lines from server, daemon and CLI |
| `DAEMON_DISABLED` | off | CLI `query` never uses a daemon |
| `LLM_MODE` | `none` | `cli` / `api` / `none` |
| `LLM_PROVIDER` | `anthropic` | |
| `LLM_MODEL` | `sonnet` | |
| `LLM_API_KEY` | falls back to `ANTHROPIC_API_KEY` | |
| `LLM_BASE_URL` | — | |
| `CLAUDE_BIN` | `claude` | |
| `WORKERS` | `1` | >1 → cluster mode (§3.2.1) |
| `SEARCH_HOST` | off | `1` → in cluster mode, a search host runs the workers' LanceDB reads (§3.2.2); ignored otherwise |
| `SEARCH_HOST_CACHE_MAX_BYTES` | `STORAGE_CACHE_MAX_BYTES` | the search host's LanceDB cache budget in bytes (§3.2.2); index runs and workers without a host keep `STORAGE_CACHE_MAX_BYTES` |
| `SEARCH_HOST_MAX_QUERIES` / `SEARCH_HOST_VECTOR_QUERIES` | `32` / `8` | the host's concurrent queries, and its vector queries among them (§3.2.2) |
| `SEARCH_HOST_SOCKET` | — | internal: set by the primary on its workers only (never set it yourself) |
| `SWAP_WARMUP` / `SWAP_WARMUP_SECONDS` | off / `180` | `1` → warm a new table version before the search host swaps to it (§3.2.2) |
| `SIDE_INDEX` | off | `1` → side index (§3.7) |
| `SIDE_MAX_ROWS` / `FOLD_WINDOW` / `FOLD_HEAVY_WINDOW` / `FOLD_SIZE_TRIGGER` / `FOLD_DISK_FACTOR` | `10000` / `21:00-01:00` / the fold window / on / `2` | side index fold-in settings (§3.7) |
| `FILE_TOOLS` | off | `1` → `read_file`, `list_tree`, `grep_code`, `list_commits` and the new arguments are listed and served (§7) |
| `SOURCES_DIR` | the directory the last index run read | clone root for the file tools and `grep_code` (§7.5) |
| `ZOEKT_INDEX_DIR` | — | the grep index directory (holds `repos.tsv`); unset → `grep_code` answers an error and the poller and ref cache skip Zoekt |
| `ZOEKT_ADDR` / `REF_ZOEKT_ADDR` | `127.0.0.1:6070` / `127.0.0.1:6071` | gRPC addresses of the main and the ref `zoekt-webserver` (§7.6) |
| `ZOEKT_FILE_LIMIT` | `2097152` | `-file_limit` for `zoekt-git-index` |
| `GREP_CONCURRENCY` / `GREP_TIMEOUT_MS` / `GREP_MAX_MATCHES` / `GREP_MAX_REPLY_BYTES` | `4` / `10000` / `1000000` / `134217728` | `grep_code` limits (§7.6); a value that is not a positive integer means the default |
| `REF_CACHE_DIR` | — | ref cache directory; unset → default-branch refs only (§7.8) |
| `REF_CACHE_MAX_BYTES` | `5 GiB` | ref cache size cap |
| `FRESH_CLONES` | off | `1` → versioned clones, retired-version GC, and the poller if enabled (§3.6) |
| `MERGE_POLL_SECONDS` | off | seconds between merge poller cycles; needs `FRESH_CLONES=1` (§3.6) |
| `INDEX_ON_CHANGE_MINUTES` / `INDEX_ON_CHANGE_FIRST_DELAY_S` | off / the interval | index on change (§3.6) |

Variables read without the `CODE_SEARCH_` prefix: `GITHUB_TOKEN`,
`GITHUB_TOKEN_FILE`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`,
`GITHUB_APP_PRIVATE_KEY_FILE`, `GITHUB_API_URL`, `GITHUB_SERVER_URL` (§7.9),
`INDEX_ORGS` (the orgs the poller lists, §3.6) and `ZOEKT_BIN_DIR` (where
`zoekt-git-index` is found; else `PATH`).

`resolveLlmMode(explicit, apiKey)` mirrors agent-core's single-shot (what
indexing actually uses), with `explicit` = `ANVIL_LLM_MODE` (bridged from
`llm.mode`):

1. Explicit `'cli'`/`'api'`/`'none'` wins (`api` without a key → `none`).
2. Otherwise (an unrecognised value): `apiKey` set → `'api'`; `which
   <claudeBin>` succeeds → `'cli'`; else `'none'`.

API-key bridging at load time:

- `EMBEDDING_API_KEY` + provider → `MISTRAL_API_KEY` /
  `OPENAI_API_KEY` / `VOYAGE_API_KEY` (only if not already set).
- `RERANKER_API_KEY` + provider → `COHERE_API_KEY` / `VOYAGE_API_KEY`.
- `OLLAMA_HOST` set on `process.env` for downstream consumers.

### 10.1 Daemon + CLI (`src/daemon/`, `src/cli/`, `src/backends/`)

`code-search-daemon --workspace <path>` — project = basename of the
resolved path (validated like every project name: one path segment, not
`daemon` / `projects`). Boot: resolve config (workspace layer included) →
refuse to start if a daemon already answers `health` on
`<dataDir>/daemon/<project>.sock` (a stale socket is removed) → bind the
RPC socket (its claim on the project) → write `<project>.pid` → initial
index → start the watcher. All index runs (initial, watcher batch,
`index.force`) go through one serial queue; a batch that arrives while a
watcher run is queued folds into it (one run per batch). `InProcessBackend`
calls knowledge-core's `invalidateRetriever` after every index run and
after `index.invalidate`, so the next search sees the new state. On
SIGINT/SIGTERM it removes only its own socket (inode check; it leaves the
handle open rather than unlink a path another daemon took over) and its pid
file (if it still holds its pid).

`RpcServer` dispatches only the handlers' own method names; requests
without an `id` are notifications (run, never answered); a batch array gets
one `-32600` error.

`code-search` (`cli/index.ts`) parses each subcommand's own flags and
positionals in any order (`query --project ws "text"`); unknown flags,
invalid `--format` / `--top-k` / `--mode` exit 2. `query` / `status` resolve
the workspace layer from the cwd, `index` from its path. `query` uses the
daemon when `pickBackend` gets a ping (`--no-daemon` / `daemon.disabled`
skip it); `status` reports `daemonAlive` from a ping and never touches a
project that has no index (`indexed: false`, nothing created); `reset`
deletes only `<dataDir>/<project>` for a valid project name. `code-search
daemon` runs the daemon as a child and forwards SIGINT/SIGTERM/SIGHUP to
it, exiting with its status; `serve` / `mcp` run `src/index.ts` in-process
(`mcp` = `--local`, i.e. stdio over the cwd or a path; `mcp --remote URL`
is the proxy).

## 11. File layout

```
packages/code-search-mcp/
├── package.json
├── tsconfig.json
├── README.md
├── CLAUDE.md
├── ARCHITECTURE.md
├── build.mjs                                ← esbuild bundle script
├── scripts/build-zoekt.sh                   ← builds zoekt-git-index + zoekt-webserver at a pinned commit
├── scripts/load-test-search-host.mjs        ← search-host load test (not in npm test)
└── src/
    ├── index.ts                             ← code-search-mcp entry + mode dispatch + clone-update
    ├── server.ts                            ← startServer + ServerContext + autoIndex + trackedIndex + cluster + freshness wiring
    ├── index-child.ts                       ← one index run in its own process (cluster)
    ├── index-status.ts                      ← indexing status shape (failures / updates / lastChecked)
    ├── search-host.ts                       ← search host process (cluster, CODE_SEARCH_SEARCH_HOST=1)
    ├── ref-cache.ts                         ← branch / tag / commit checkouts, leases, eviction
    ├── ref-pool.ts                          ← ref cache leases over IPC (cluster)
    ├── grep-pool.ts                         ← grep concurrency gate over IPC (cluster)
    ├── repo-identity.ts                     ← clone → GitHub org/repo/commit + permalinks
    ├── git-exec.ts / fs-retry.ts            ← niced git runner / EINVAL retry
    │
    ├── core/
    │   ├── config.ts                        ← unified CodeSearchConfig resolver
    │   ├── env-config.ts                    ← loadServerConfig (back-compat shim) + resolveLlmMode
    │   ├── project-name.ts                  ← validateProjectName
    │   └── version.ts                       ← PACKAGE_VERSION (from package.json)
    │
    ├── backends/                            ← SearchBackend: in-process + daemon client
    ├── daemon/                              ← code-search-daemon: watcher + UDS JSON-RPC
    ├── cli/
    │   └── index.ts                         ← code-search subcommands
    ├── observability/                       ← Prometheus metrics + structured logger
    ├── projects/
    │   └── registry.ts                      ← multi-project registry + quotas
    │
    ├── transports/
    │   ├── http-transport.ts                ← Streamable HTTP (stateless)
    │   └── remote-proxy.ts                  ← stdio → /mcp forwarder
    │
    ├── middleware/
    │   ├── auth.ts                          ← none/api-key/jwt + rate limit
    │   └── rate-limit.ts                    ← SlidingWindow + RateLimiter
    │
    ├── tools/
    │   ├── search.ts                        ← search_code / _semantic / _exact / get_code_snippet
    │   ├── search-filters.ts                ← languages / paths filters → SQL predicate
    │   ├── graph.ts                         ← 10 graph tools
    │   ├── graph-links.ts                   ← permalinks for graph answers
    │   ├── profile.ts                       ← list_repos / get_repo_profile
    │   ├── index-tools.ts                   ← index_status
    │   ├── files.ts                         ← read_file / list_tree + clone-root and repo resolution
    │   ├── grep.ts                          ← grep_code
    │   ├── commits.ts                       ← list_commits
    │   ├── indexed-commit.ts                ← repo → commit it was indexed at
    │   ├── quarantine.ts                    ← side-index quarantine read
    │   └── validate.ts                      ← validateArgs + toolText / toolError
    │
    ├── zoekt/                               ← grep_code's engine: gRPC client, proto codec, query, glob, languages, result, gate
    ├── github/                              ← credentials (App / token), REST + GraphQL client, shared instance
    ├── fresh/
    │   ├── clone-versions.ts                ← versioned clones, locks, GC, clone-update command
    │   ├── poller.ts                        ← merge poller
    │   ├── github-graphql.ts                ← org repo listing query
    │   └── scheduler.ts                     ← index-on-change scheduler
    │
    ├── resources/
    │   └── resources.ts                     ← static + dynamic URIs
    │
    └── sources/
        ├── local-path.ts                    ← discoverLocalRepos
        └── github-org.ts                    ← cloneOrUpdateOrg
```

## 12. Runtime dependencies

From `package.json`:

- `@modelcontextprotocol/server` + `@modelcontextprotocol/node` (^2.0.0) —
  MCP SDK v2 (`createMcpHandler` for stateless HTTP, stdio transport).
- `@esankhan3/anvil-knowledge-core` — chunking, retrieval, indexing,
  repo profiling, graph store, side index. Search, graph, profile and index
  tools and the resources delegate here.
- `@esankhan3/anvil-agent-core` — LLM runner shim used during repo
  profiling and service mesh inference.
- `@grpc/grpc-js` — transport of `grep_code`'s gRPC calls to `zoekt-webserver`.
- `@lancedb/lancedb-*` native bindings as `optionalDependencies`.

`zoekt-webserver` and `zoekt-git-index` are not npm dependencies: they are
separate binaries (`scripts/build-zoekt.sh`) that the deployment runs next to
the server.

Build: `node build.mjs` bundles three bin targets — `dist/index.js`,
`dist/cli/index.js`, `dist/daemon/index.js`. No `tsc` for shipping;
`tsc -b --watch` in dev only.

## 13. Tests

`src/__tests__/` (`node --test` on the built `dist/__tests__/`): config
resolver + CLI flag parsing, daemon RPC (wire + protocol edges), graph
tools (JSON and SQLite system graph, links), tool input validation /
descriptors / search metrics and filters, stateless HTTP, `/metrics`
endpoint + index collector, observability, project registry, HTTP auth,
the index status shape, plus end-to-end tests that spawn the built binaries
against a git fixture and a fake OpenAI-compatible embedder (`_harness.ts`):
argv handling, server lifecycle, `POST /index` + cluster mode, cluster status
(worker memory), the search host in a cluster (tools through it, status and
metrics, refresh after a run, a killed host restarted while a search waits, its
own cache budget, limits), remote proxy, daemon runtime.

The file tools, `grep_code`, `list_commits` and the ref cache are tested with
fixtures and a fake GitHub (`_github-fake.ts`, `_ref-fixture.ts`); the Zoekt
client, codec, query, gate and limits have unit tests, and `zoekt-live.test.ts`
runs against real `zoekt-webserver` / `zoekt-git-index` binaries found through
`ZOEKT_BIN_DIR` or `PATH`. The merge poller, versioned clones and the
index-on-change scheduler have their own tests. Retrieval, indexing and the
side index itself are covered by `@esankhan3/anvil-knowledge-core`'s tests.
