# code-search-mcp

[![npm](https://img.shields.io/npm/v/@esankhan3/code-search-mcp)](https://www.npmjs.com/package/@esankhan3/code-search-mcp)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Code search for AI agents, across every repository you own.**

`code-search-mcp` is a Model Context Protocol server that indexes many
repositories at once and gives any MCP client (Claude Code, Claude Desktop,
Cursor, or your own agent) things that `grep` and plain vector search
can't:

- **Hybrid search that finds the right code.** It handles exact identifiers,
  partial names, error strings and plain-English questions in one query path.
- **A code graph.** Agents can see callers, callees, call chains, dead code,
  and the blast radius of a diff.
- **A system graph across repositories.** It links the HTTP routes, gRPC
  services, Kafka topics, database tables, env vars and shared types that
  connect your services, so "who consumes this topic?" has an answer.
- **Optional file and literal-search tools.** Read a file or list a tree at
  any branch, tag or commit, run exact text and regex search (`grep_code`),
  and list commits.
- **Fresh answers.** An optional merge poller and a side index keep search
  results current without a full re-index.

It runs on a laptop over stdio, or as a shared HTTP server for a whole team.

```sh
npm install -g @esankhan3/code-search-mcp
ollama pull bge-m3                                   # or use an OpenAI / Voyage / Mistral key
claude mcp add code-search -- code-search-mcp --local ~/code
```

That's it. Your agent now knows your codebase. The **[step-by-step guide](./RUNNING.md)**
covers every way to run it.

---

## Contents

- [What your agent can ask](#what-your-agent-can-ask)
- [Quick start](#quick-start)
- [Tools](#tools)
- [Literal search, file tools and refs](#literal-search-file-tools-and-refs)
- [How it works](#how-it-works)
- [Freshness](#freshness)
- [The side index](#the-side-index)
- [Ways to run it](#ways-to-run-it)
- [Configuration](#configuration)
- [Security and operations](#security-and-operations)
- [Supported languages](#supported-languages)
- [Requirements](#requirements)
- [Upgrading to 2.0.0](#upgrading-to-200)
- [Design principles](#design-principles)
- [Development](#development)

---

## What your agent can ask

| Question | Tool the agent reaches for |
|---|---|
| "Where do we verify JWTs?" | `search_code`: semantic + keyword + symbol search, fused |
| "Find `CompanySearchResponse`." / "Anything named `*SearchResponse`?" | `search_exact`: exact and partial identifier match, no embedder needed |
| "Every line that calls `legacyRetry(`" | `grep_code`: literal or regex over every indexed repo (needs the file tools and Zoekt) |
| "Who calls `createInvoice`, and from which repos?" | `find_callers` |
| "If I change `billing/tax.ts`, what breaks?" | `impact_analysis` (follows dependents across repos) |
| "What does this diff touch?" | `detect_changes`: diff hunks → changed entities → their dependents |
| "How does a request get from `checkout` to `ledgerWrite`?" | `trace_path`: shortest call chain |
| "Which services read the `orders.created` topic?" | `get_cross_repo_edges` |
| "What does this repo do and how is it laid out?" | `get_repo_profile` / `get_architecture` |
| "Show `config/app.yml` on the `release-5` branch" | `read_file` with `ref` (needs the file tools) |

---

## Quick start

**1. Install.** Requires Node.js 20 or newer and `git`.

```sh
npm install -g @esankhan3/code-search-mcp
```

This installs three commands: `code-search` (CLI), `code-search-mcp`
(MCP server) and `code-search-daemon` (watch-and-reindex).

**2. Pick an embedder.** The default (`auto`) uses the first one it finds:

| You have | It uses |
|---|---|
| `CODE_SEARCH_EMBEDDING_BASE_URL` set | any OpenAI-compatible endpoint |
| Ollama running locally | Ollama, model `bge-m3` (fully offline) |
| `MISTRAL_API_KEY` | Codestral Embed |
| `OPENAI_API_KEY` | OpenAI |
| `VOYAGE_API_KEY` | Voyage |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` or a logged-in Gemini CLI | Gemini |

**3. Index and query from the terminal.**

```sh
code-search index ~/code --project acme       # one repo, or a folder full of repos
code-search query --project acme "where do we retry failed webhooks"
code-search query --project acme "WebhookRetryPolicy" --mode bm25
```

**4. Connect your MCP client.**

```sh
# Claude Code
claude mcp add code-search -- code-search-mcp --local ~/code --project acme
```

```jsonc
// Claude Desktop (claude_desktop_config.json) or Cursor (~/.cursor/mcp.json)
{
  "mcpServers": {
    "code-search": {
      "command": "code-search-mcp",
      "args": ["--local", "/Users/me/code", "--project", "acme"]
    }
  }
}
```

The guide covers team servers, Docker, GitHub orgs, object storage and
troubleshooting: **[RUNNING.md](./RUNNING.md)**.

---

## Tools

Every tool validates its arguments against its schema and returns
`isError: true` with a reason when they are wrong. Seventeen tools are always
on. Seven more (`read_file`, `list_tree`, `grep_code`, `list_commits`,
`get_line_history`, `get_commit_pull_requests`, `get_pull_request`) are
listed and served only when the server runs with **`CODE_SEARCH_FILE_TOOLS=1`**
(off by default).

### Search

| Tool | What it does | Available |
|---|---|---|
| `search_code` | Hybrid search: vector + keyword + symbol + phrase tiers, fused, then expanded through the code graph and optionally reranked. Needs the embedder | always |
| `search_semantic` | Vector-only: paraphrases and intent. Needs the embedder | always |
| `search_exact` | Keyword search led by exact and partial symbol-name and exact-phrase hits; works without an embedder | always |
| `get_code_snippet` | The source of one entity by name (`repo::file::entity`), cheaper than reading the whole file | always |
| `grep_code` | Exact literal or RE2 regex search over every line of the indexed repos, with totals, at the default branch or a `ref` | file tools on, and a Zoekt grep index configured |

The three search tools take `query`, `maxResults` and `repos`. With the file
tools on, they also list two filters: `languages` (for example `Go`, `ts`) and
`paths` (globs relative to the repo root). The filters are accepted whether or
not they are listed. Results carry a GitHub permalink line when the clone's
`origin` is a GitHub repository.

### Graph

| Tool | What it does | Available |
|---|---|---|
| `find_callers` / `find_dependencies` | Who calls a symbol, and what it calls. `calls` edges by default; `relations` adds imports, uses, type refs and inheritance | always |
| `trace_path` | Shortest call chain between two symbols, or everything reachable from one | always |
| `impact_analysis` | Dependents of a file or entity, up to 5 hops, across repositories | always |
| `detect_changes` | Maps a git diff to the entities whose lines changed, plus their dependents. Needs a local repo | always |
| `search_graph` | Structural query: nodes by name (regex), type, file or repo, ranked by connectivity | always |
| `find_dead_code` | Entities nothing references (heuristic) | always |
| `get_repo_graph` | One repository's entities and edges | always |
| `get_cross_repo_edges` | Links between repositories, each with the evidence that produced it | always |
| `get_architecture` | Project overview: repository roles, key flows, connections | always |

Symbols are matched by exact name or full `repo::file::entity` id.
`fuzzy: true` matches a case-insensitive substring. Multi-hop traversals are
bounded (50k nodes, 1 s), so a hub symbol in a large org gets a partial
answer that says so, never a hang. Graph answers include GitHub links when the
clone's `origin` is a GitHub repository.

### Profiles and index

| Tool | What it does | Available |
|---|---|---|
| `list_repos` | Indexed repos with role, domain and description, 100 per page; filter with `query`, page with `offset`. With the file tools on, `sort` (`name` or `pushed`) and `direction` are listed too | always |
| `get_repo_profile` | A repository's tech stack, structure and entry points. Profiles are generated during indexing, and only when an LLM is configured | always |
| `index_status` | Chunks per repo, embedder, last index time, vector-index health, and the repos the side index holds at an older state | always |

### Files and commits

| Tool | What it does | Available |
|---|---|---|
| `read_file` | A file with line numbers, up to 2,000 lines or 200,000 bytes per call; continue with `startLine` (and `startByte` inside a very long line) | file tools on |
| `list_tree` | Files and directories under a path, breadth-first to `depth` (default 1, max 10), up to `maxEntries` (default 1,000) | file tools on |
| `list_commits` | Commits of a repo, newest first, read live from GitHub. Filters: `ref`, `since`, `until`, `author`, `query`, `path`. Needs GitHub credentials | file tools on |
| `get_line_history` | The commits that changed given lines of a file, newest first, with the changed lines of each: first-parent history, renames followed. One `startLine`/`endLine` range or up to 10 `ranges`; `ref`, `maxCommits` (default 10, max 50). The answer is bounded and says how to continue. Needs GitHub credentials | file tools on |
| `get_commit_pull_requests` | The pull requests each of 1-50 commits belongs to (state, merge date, base branch, labels), in one GitHub GraphQL call. Needs GitHub credentials | file tools on |
| `get_pull_request` | One pull request in full: description, state, labels, reviews, size, closing and referenced issues, ticket keys mentioned, changed files (no diff). Needs GitHub credentials | file tools on |

Plus MCP resources: `code-search://repos`, `code-search://system-graph`,
`code-search://repo/{name}/profile`, `code-search://repo/{name}/graph`.

---

## Literal search, file tools and refs

The file tools read the repository clones directly, not the index. Turn them
on with `CODE_SEARCH_FILE_TOOLS=1`. The clone root is
`CODE_SEARCH_SOURCES_DIR`, or else the directory the last index run read.

- A path never leaves its repo; `.git` is never listed or served.
- Symlinks are not followed: a symlink reads as its target path, and one that
  points outside the repo is refused.
- Binary files are refused.
- Each call has limits: 10 s wall clock, 8 calls at once per process.
- Repos are named as `name`, `org/name`, `github.com/org/name`, or an
  `<org>__<repo>` folder name.

### grep_code (Zoekt)

`grep_code` is exact, not ranked: it matches a literal string (or an RE2
regex with `regex: true`) against every line, case-insensitively unless
`caseSensitive` is set. It returns the totals, then the files in Zoekt's
relevance order, each with its matching lines and line numbers. Options:
`repos`, `languages`, `paths`, `ref`, `mode` (`lines` or `files`),
`contextLines` (0-5), `maxResults` (up to 500 files) and `maxTokens`.

- Totals are exact up to the match cap (`CODE_SEARCH_GREP_MAX_MATCHES`,
  default 1,000,000). Above it the answer says "more than N matches" and the
  files listed are a sample; narrow the search with `repos`, `paths` or
  `languages`.
- The engine is [Zoekt](https://github.com/sourcegraph/zoekt). You run
  `zoekt-webserver` over a directory of shards; the server does not start it.
  Point the server at it with `CODE_SEARCH_ZOEKT_INDEX_DIR` (the shard
  directory) and `CODE_SEARCH_ZOEKT_ADDR` (gRPC address, default
  `127.0.0.1:6070`). While `CODE_SEARCH_ZOEKT_INDEX_DIR` is unset, `grep_code`
  answers with an error that points to `search_exact`.
- Files the index skips (binary, over 2 MB, minified with too many trigrams)
  are not searched.
- `scripts/build-zoekt.sh` in the source repository builds `zoekt-git-index`
  and `zoekt-webserver` at a pinned Zoekt revision (it needs Go).

### Branches, tags and commits (`ref`)

`read_file`, `list_tree` and `grep_code` take a `ref`: a branch, tag, or
commit (full SHA or at least 7 characters). Without it they read the default
branch as indexed.

- A ref that names the clone's default branch or `HEAD` is served from the
  clone and the main index, with no network.
- Any other ref is fetched from GitHub on first use as a depth-1 checkout (a
  few seconds, up to a minute for a large repo), cached, and removed after 24
  hours unused or when the cache is over its size limit.
- `grep_code` with a `ref` needs `repos` (at most 10) and a second
  `zoekt-webserver` for the cached checkouts, at `CODE_SEARCH_REF_ZOEKT_ADDR`
  (default `127.0.0.1:6071`) reading `<CODE_SEARCH_REF_CACHE_DIR>/zoekt`;
  `zoekt-git-index` must be on `PATH` or in `ZOEKT_BIN_DIR`.
- Refs other than the default branch need `CODE_SEARCH_REF_CACHE_DIR`
  (without it only default-branch refs are served) and GitHub credentials.
  The cache holds at most `CODE_SEARCH_REF_CACHE_MAX_BYTES` (default 5 GiB)
  and refuses a fetch when its disk has under 5 GiB free.

GitHub credentials, for refs and `list_commits`: a GitHub App
(`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`)
or a token (`GITHUB_TOKEN`, or `GITHUB_TOKEN_FILE` to read it from a file at
each use).

---

## How it works

```mermaid
flowchart LR
  subgraph Index["Indexing (incremental)"]
    direction TB
    A[Discover repos] --> B[Change check per repo<br/>git SHA + working-tree snapshot]
    B --> C[AST chunking<br/>tree-sitter, 11 languages]
    C --> D[Per-repo code graph<br/>calls, imports, types, inheritance]
    C --> E[Cross-repo signals<br/>routes, topics, tables, env vars, ...]
    E --> F[Hash-join correlation<br/>14 strategies]
    D & F --> G[(System graph<br/>SQLite)]
    C --> H[Embed only changed chunks<br/>reuse vectors by content hash]
    H --> I[(LanceDB<br/>vectors + full-text + trigram indexes)]
  end
  subgraph Query["Query"]
    direction TB
    Q[Query] --> K[Classify:<br/>identifier, path, error, natural language]
    K --> V[Vector] & BM[Keyword BM25<br/>tokens + identifier parts] & S[Symbol names<br/>exact + trigram substring] & P[Exact phrase]
    V & BM & S & P --> R[Weighted rank fusion<br/>+ exact-symbol pin + dedupe]
    R --> X[Graph expansion<br/>callers, callees, type refs]
    X --> RR[Optional cross-encoder rerank]
  end
  I --> V & BM & S & P
  G --> X
```

**Chunks follow the code's structure.** Files split at definition boundaries
(functions, classes, methods, top-level constants), not every N lines. Each
chunk carries a context prefix (file path, module and imports) that is
embedded with it.

**Four retrieval tiers run in parallel.** Vector search catches intent.
BM25 runs over the raw tokens and over the parts of compound identifiers, so
"expected backlog count" finds `verifyExpectedBacklogCount`. A symbol tier
matches entity names exactly and as substrings through a trigram index, so
`SearchResponse` finds `CompanySearchResponse`. A phrase tier matches error
strings word for word. A query classifier weights the tiers per query:
identifiers lean on keywords, questions lean on vectors.

**The graph does more than draw diagrams.** It feeds retrieval (seed hits pull in
their callers and callees) and answers structural questions directly.
Cross-repository edges come from 14 detectors: npm and workspace
dependencies, shared types, env vars, Kafka and other topics, HTTP routes
(including template-literal client URLs), gRPC services, database schemas,
Redis keys, S3 buckets, OpenAPI contracts, docker-compose and Kubernetes
service references, and shared constants.

**The index maintains itself.**
- Each cycle touches only what changed:
  - repositories are checked concurrently;
  - only changed files are re-chunked;
  - only chunks whose text changed are re-embedded;
  - the system graph is updated in place.
- The vector index is built once the table passes 10,000 rows and retrains
  itself as the corpus grows (`CODE_SEARCH_VECTOR_RETRAIN_RATIO`).
- The number of IVF partitions probed per query is calibrated against an
  exact scan (target recall@10 of 0.95, stopping earlier where more probes
  add little).
- The embedder is pinned per index: querying with a different model or
  dimension size is an error, never silently wrong results.

---

## Freshness

By default the index reflects the clones as of the last index run. Three
settings, all off by default and all running in the writer (the single process
or the cluster primary), bring changes in sooner.

**Versioned clones** (`CODE_SEARCH_FRESH_CLONES=1`). Each repo folder under
the clone root becomes a symlink to a version directory under
`.versions/<folder>/`. An update builds the next version beside the current
one and switches the link with one atomic rename, so a reader sees one whole
version and never waits. Readers pin one version per call, and `grep_code`
repeats a search whose answer mixed two commits of the same repo. Old versions
are deleted after 10 minutes, never during an index run.
`code-search-mcp clone-update --root <dir> [--concurrency 8] < folders` is the
command a clone sync can use to update clones this way; it prints one line per
folder: `<folder><TAB>advanced|same|skipped-locked|failed <reason>`.

**Merge poller** (`CODE_SEARCH_MERGE_POLL_SECONDS=<seconds>`, needs
`CODE_SEARCH_FRESH_CLONES=1`). For each org in `INDEX_ORGS` (comma-separated),
every interval the poller lists the org's repos and their default-branch
commit through the GitHub GraphQL API. For each clone whose HEAD differs, it
builds a new clone version, switches the link, re-indexes that repo with
Zoekt (when `CODE_SEARCH_ZOEKT_INDEX_DIR` is set), waits until `grep_code`
serves the new commit, and marks the semantic index dirty. It spends a
bounded share of the GraphQL rate limit, backs off after failures, and acts
only on repos it sees listed: new, deleted and renamed repos are left to
whatever syncs your clones. Needs GitHub credentials. Its state is in
`/status` under `freshness`, and its metrics are `poller_cycles_total`,
`poller_swaps_total` and `poller_visible_seconds`.

**Index on change** (`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES=<n>`). A check every
15 seconds starts an index run when a clone changed since the last run
started, the index is ready, no run is going, `n` minutes have passed since the
last start and the first delay has passed
(`CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S`, default `n` minutes). A failed
run marks the change dirty again. With the side index on, a run also starts
when a fold-in is due.

---

## The side index

**What it is.** With `CODE_SEARCH_SIDE_INDEX=1`, an index run writes the
chunks of changed repos into a small second table (`chunks_side`) and deletes
the changed repos' old rows from the big main table (`chunks`) with deletion
marks, instead of rewriting main and its indexes. The work of a run follows
what changed, not the size of the index. Once a day, inside a time window, a
**fold-in** moves the side rows into main and rebuilds main's indexes.

**Zero-stale guarantee.** Searches never see the old and the new rows of a
repo together, and never see a half-written index:

- Every write goes to table versions that no reader opens. One atomic manifest
  publish (`side_manifest.json`) names the versions that readers use, and it
  happens only after the new rows are read back and checked against the
  expected content.
- A reader pins both tables at the manifest's versions for the whole request
  and merges their results (vector by distance, text by BM25 score computed
  with the statistics of main and side together). If a pinned version is
  cleaned up mid-search, the search runs again on the current generation.
- A run killed at any point leaves the published snapshot as it was; the next
  run rolls the unpublished writes back.

**Fold-in.** A fold-in is due when:

| Reason | When |
|---|---|
| `window` | Inside the fold window (default `21:00-01:00` UTC), once per window, when the side holds rows |
| `deletions` | Inside the window, when deleted rows reach 5% of main's live rows |
| `size` | The side holds `CODE_SEARCH_SIDE_MAX_ROWS` rows (default 10,000); any time, unless `CODE_SEARCH_FOLD_SIZE_TRIGGER=0`, then only inside the window |

The vector index retrain and the nprobes recalibration are heavy, so they run
only inside the heavy window (`CODE_SEARCH_FOLD_HEAVY_WINDOW`, default: the
fold window). A fold-in (or a main prune) starts only when the disk holds
enough free space for the optimize it runs: about twice the live index size
for a fold-in (`CODE_SEARCH_FOLD_DISK_FACTOR`), once for a prune, plus a
margin. Short of that the step is skipped and logged, the side keeps growing,
and search stays correct, only slower. Table versions the manifest no longer
pins are pruned after an hour plus the measured duration of the run that
replaced them.

**Quarantine.** If one repo's new rows fail the check before a publish, that
repo is quarantined instead of blocking every publish: it stays at its last
published rows and commit, every other repo publishes, and a later run that
verifies it releases it. Search results from a quarantined repo carry a note
that they are stale and as of which commit. A run may newly quarantine at most
`max(5, 2% of the repos it changes)`; more than that, or a failure no repo
owns, is a systemic failure and the run publishes nothing.

**Status.** Quarantine and fold-in state show up in:

- `GET /status` and `GET /admin/api/status`: `indexing.failures` (the last 20
  failed runs, newest last; a run that set repos aside is recorded as a
  failure that names each repo, its reason and the commit it is served at),
  `indexing.updates` (the last 20 runs that changed the index, with kind
  `side run`, `full run` or `fold-in (<reason>)`, rows written and deleted),
  and `indexing.lastChecked` (when the last successful run checked, and how
  many runs since the last update changed nothing).
- `GET /admin/api/status` also carries a `sideIndex` block: generation,
  main and side row counts, deleted rows, last fold-in, fold and heavy
  windows, next window, why a fold-in is due, retrain or calibration waiting
  for the heavy window, the last skipped step and its reason, and the
  quarantined repos with how long each has been stale.
- The `index_status` tool lists quarantined repos.
- `code_search_side_quarantined_repos` on `/metrics` (alert on a value above 0).

**Turning it on and off.** The first run with the flag on builds a normal
index into main and publishes the first manifest. Turning the flag off later
folds the side into main, checks every repo's rows, and removes the manifest
and the side table, so the plain path resumes on a main that holds everything.
With the flag off and no manifest, nothing about the side index runs.

---

## Ways to run it

| Mode | Command | Use it for |
|---|---|---|
| **Local, stdio** | `code-search-mcp --local ~/code` | One developer; the index lives on your machine |
| **GitHub org** | `code-search-mcp --local "github:my-org/api-*"` | Clone or refresh matching repos, then serve them |
| **Team server** | `code-search-mcp --serve ~/code --auth api-key` | One index for everyone, over Streamable HTTP at `/mcp` |
| **Remote proxy** | `code-search-mcp --remote https://search.internal` | A thin local stdio bridge to a team server; nothing indexed locally |
| **Daemon** | `code-search-daemon --workspace ~/code` | Watch files and re-index on change; the CLI queries it over a local socket |
| **Docker** | `docker build -f Dockerfile.all-in-one …` | One image with Ollama, the embedder and reranker models baked in |

The team server binds its port before the first index runs, so health
probes answer immediately (`/ready` is 503 until the index can serve).
It serves every `/mcp` request statelessly, which makes restarts free and
lets it scale across cores with `CODE_SEARCH_WORKERS=N`. In that mode one
primary does all writes, each index run in a child process it forks, and N
workers serve.

With `CODE_SEARCH_SEARCH_HOST=1` (cluster mode), the primary also runs one
**search host** process that performs every LanceDB read for the workers over
a Unix socket, so one cache serves them all. The primary restarts it if it
exits (after 1, 2, 5, then 10 s) and kills and restarts it if it stops
answering. With `CODE_SEARCH_SWAP_WARMUP=1` the host runs a sample of
queries on a new index version before switching to it, so the first searches
after a re-index are not cold (budget `CODE_SEARCH_SWAP_WARMUP_SECONDS`,
default 180).

For stateless pods, vectors can live in S3 or MinIO (`s3://` LanceDB URIs) and
index artifacts in MongoDB. See [RUNNING.md § Object storage](./RUNNING.md#9-stateless-deployments-object-storage).

---

## Configuration

Five layers, lowest to highest precedence:

1. built-in defaults
2. `~/.code-search/config.yaml` (per user)
3. `<workspace>/.code-search.yaml` (per workspace)
4. `CODE_SEARCH_*` environment variables
5. CLI flags: any setting as `--<dotted.path> <value>`, e.g. `--retrieval.max-chunks 12`

`code-search --print-config` prints the resolved result with secrets
redacted. An unknown flag exits with status 2 instead of being ignored.

```yaml
# .code-search.yaml
embedding:
  provider: openai          # auto | ollama | openai | voyage | codestral | openai-compatible | gemini-oauth | custom
  model: text-embedding-3-small
  dimensions: 1536
reranker:
  provider: none            # ollama (default, qwen2.5-coder:7b) | cohere | voyage | openai-compatible | none
retrieval:
  max_chunks: 12
indexing:
  reindex_interval_ms: 1800000   # team server: re-index every 30 min
```

### Environment variables

Variables without a default are unset unless you set them. Features marked
"off" do nothing until set.

**Server and auth**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_PORT` / `_HOST` | `3100` / `127.0.0.1` | HTTP bind |
| `CODE_SEARCH_AUTH_MODE` | `none` | `none`, `api-key` or `jwt` |
| `CODE_SEARCH_AUTH_API_KEYS` | none | Comma-separated API keys |
| `CODE_SEARCH_AUTH_JWT_SECRET` / `_AUTH_JWT_ISSUER` | none / `code-search-mcp` | JWT (HS256) verification |
| `CODE_SEARCH_RATE_LIMIT_PER_MINUTE` | `100` | Per-identity limit |
| `CODE_SEARCH_WORKERS` | `1` | Above 1: cluster mode with that many HTTP workers (at most 16) |
| `CODE_SEARCH_SERVER` / `CODE_SEARCH_API_KEY` | none | Remote-proxy target and its key |

**Indexing and storage**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_DATA_DIR` | `~/.anvil/knowledge-base` | Where indexes live |
| `CODE_SEARCH_REINDEX_INTERVAL` | `0` (off) | `30m`, `1h`, or milliseconds of at least one minute |
| `CODE_SEARCH_CHUNKING_MAX_TOKENS` | `500` | Chunk size |
| `CODE_SEARCH_INDEX_CONCURRENCY` | cores, capped by memory | Repos processed at once |
| `CODE_SEARCH_STORAGE_VECTOR_URI`, `_STORAGE_BLOB_BACKEND` (`fs` or `mongo`), `_STORAGE_MONGO_URI` / `_STORAGE_MONGO_DB`, `_STORAGE_S3_ENDPOINT` / `_STORAGE_S3_REGION` / `_STORAGE_S3_ALLOW_HTTP`, `_STORAGE_CACHE_DIR` / `_STORAGE_CACHE_MAX_BYTES` | local files | Object-storage deployment |

**Embedding, reranking and retrieval**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_EMBEDDING_PROVIDER` | `auto` | Embedder |
| `CODE_SEARCH_EMBEDDING_MODEL` / `_EMBEDDING_DIMENSIONS` | provider's / `1024` | Model and vector size |
| `CODE_SEARCH_EMBEDDING_API_KEY` / `_EMBEDDING_BASE_URL` / `_EMBEDDING_HEADERS` | none | Credentials, endpoint, extra headers (`Name=value,...`) |
| `CODE_SEARCH_OLLAMA_HOST` (or `OLLAMA_HOST`) | `http://localhost:11434` | Ollama address |
| `CODE_SEARCH_EMBEDDING_BATCH_SIZE` / `_EMBEDDING_CONCURRENCY` | `128` (Ollama `10`) / `8` (Ollama `1`) | Embedding throughput |
| `CODE_SEARCH_EMBEDDING_TIMEOUT_MS` / `_EMBEDDING_MAX_RETRIES` / `_EMBEDDING_MAX_429_RETRIES` | `60000` / `5` / `30` | Embedding request resilience |
| `CODE_SEARCH_RERANKER_PROVIDER` | `ollama` | `ollama`, `cohere`, `voyage`, `openai-compatible` or `none` |
| `CODE_SEARCH_RERANKER_MODEL` / `_RERANKER_API_KEY` / `_RERANKER_BASE_URL` | `qwen2.5-coder:7b` for Ollama | Reranker |
| `CODE_SEARCH_RETRIEVAL_MAX_CHUNKS` / `_RETRIEVAL_MAX_TOKENS` | `8` / `12000` | Retrieval budget |
| `CODE_SEARCH_VECTOR_NPROBES` | calibrated per index | Fix the IVF probes per query (lower is faster, less recall) |
| `CODE_SEARCH_VECTOR_RETRAIN_RATIO` | `0.3` | Retrain the vector index after this share of rows has changed; `0` disables |
| `CODE_SEARCH_RETRIEVER_TTL_MS` | `30000` | How often a read-only process checks for a new index; `0` disables |
| `CODE_SEARCH_AUTO_ROUTE` | off | `1` or `true`: pre-filter repos by query before searching |

**LLM enrichment (repo profiles, service mesh)**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_LLM_MODE` | `none` | `cli` (a `claude` binary), `api`, or `none` (profiles and service mesh are skipped) |
| `CODE_SEARCH_LLM_PROVIDER` / `_LLM_MODEL` | `anthropic` / `sonnet` | API mode |
| `CODE_SEARCH_LLM_API_KEY` / `_LLM_BASE_URL` / `_LLM_HEADERS` | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` for the key | API mode credentials |
| `CODE_SEARCH_CLAUDE_BIN` (or `CLAUDE_BIN`) | `claude` | CLI mode binary |

**File tools, grep and refs**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_FILE_TOOLS` | off | `1` lists and serves `read_file`, `list_tree`, `grep_code`, `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request` and the search filters |
| `CODE_SEARCH_SOURCES_DIR` | the last index run's directory | Clone root the file tools read |
| `CODE_SEARCH_ZOEKT_INDEX_DIR` | unset (`grep_code` unavailable) | Shard directory of the grep index |
| `CODE_SEARCH_ZOEKT_ADDR` | `127.0.0.1:6070` | gRPC address of `zoekt-webserver` |
| `CODE_SEARCH_ZOEKT_FILE_LIMIT` | `2097152` | Largest file `zoekt-git-index` indexes, in bytes |
| `CODE_SEARCH_GREP_CONCURRENCY` | `4` | Greps at once (pool-wide in a cluster) |
| `CODE_SEARCH_GREP_TIMEOUT_MS` | `10000` | Wall clock per grep, queue wait included |
| `CODE_SEARCH_GREP_MAX_MATCHES` | `1000000` | Match cap, above which totals are lower bounds |
| `CODE_SEARCH_GREP_MAX_REPLY_BYTES` | `134217728` | Largest reply accepted from Zoekt |
| `CODE_SEARCH_REF_CACHE_DIR` | unset (no ref cache) | Where non-default refs are checked out |
| `CODE_SEARCH_REF_CACHE_MAX_BYTES` | `5368709120` | Ref cache size limit |
| `CODE_SEARCH_REF_ZOEKT_ADDR` | `127.0.0.1:6071` | `zoekt-webserver` for ref checkouts |
| `ZOEKT_BIN_DIR` | `PATH` | Directory of `zoekt-git-index` |
| `GITHUB_TOKEN`, `GITHUB_TOKEN_FILE`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, `GITHUB_API_URL`, `GITHUB_SERVER_URL` | github.com | Credentials and GitHub Enterprise URLs |

**Freshness and the side index** (all off unless set)

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_FRESH_CLONES` | off | `1`: versioned clones |
| `CODE_SEARCH_MERGE_POLL_SECONDS` | off | Poll interval (needs `FRESH_CLONES=1`) |
| `INDEX_ORGS` | none | Orgs the merge poller watches, comma-separated |
| `CODE_SEARCH_INDEX_ON_CHANGE_MINUTES` | off | Least minutes between index-on-change runs |
| `CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S` | the interval | Wait after the server is ready before the first run |
| `CODE_SEARCH_SIDE_INDEX` | off | `1`: the side index |
| `CODE_SEARCH_FOLD_WINDOW` | `21:00-01:00` | Daily fold-in window, `HH:MM-HH:MM` UTC; empty: no window |
| `CODE_SEARCH_FOLD_HEAVY_WINDOW` | the fold window | Window for retrain and recalibration |
| `CODE_SEARCH_SIDE_MAX_ROWS` | `10000` | Side rows that make a fold-in due |
| `CODE_SEARCH_FOLD_SIZE_TRIGGER` | on | `0`: size alone does not start a fold-in outside the window |
| `CODE_SEARCH_FOLD_DISK_FACTOR` | `2` | Copies of the live index a fold-in needs free on disk |
| `CODE_SEARCH_LANCE_RETENTION_HOURS` | `1` | Age before superseded table versions are pruned |
| `CODE_SEARCH_SEARCH_HOST` | off | `1`: one search host process (cluster mode) |
| `CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES` | shared cache budget | Search host cache size |
| `CODE_SEARCH_SEARCH_HOST_MAX_QUERIES` / `_SEARCH_HOST_VECTOR_QUERIES` | `32` / `8` | Searches the host runs at once, and vector ones among them |
| `CODE_SEARCH_SWAP_WARMUP` / `_SWAP_WARMUP_SECONDS` | off / `180` | Warm a new index version before switching to it |

**Observability and daemon**

| Variable | Default | Purpose |
|---|---|---|
| `CODE_SEARCH_STRUCTURED_LOGS` | off | `1`: JSON log lines |
| `CODE_SEARCH_TELEMETRY_RECORD_QUERIES` | off | `1`: keep query text in traces |
| `CODE_SEARCH_OTEL_ENDPOINT` / `_OTEL_HEADERS` | `OTEL_EXPORTER_OTLP_*` | OpenTelemetry export |
| `CODE_SEARCH_DAEMON_DISABLED` | off | `1`: the CLI never routes queries to a running daemon |

More detail on the other settings is in
[RUNNING.md § Configuration reference](./RUNNING.md#configuration-reference).

---

## Security and operations

- **Auth.**
  - `none`: binds to `127.0.0.1` only.
  - `api-key`: `Authorization: Bearer …`, compared in constant time.
  - `jwt`: HS256; signature, issuer and a required `exp` are verified, plus `nbf` when present. The server refuses to start without a secret.
  - A public bind without auth logs a warning.
- **Limits.** A per-identity sliding-window rate limit (default 100/min).
  Per-project scopes and query quotas come from
  `<dataDir>/projects/<name>/project.yaml`.
- **Endpoints.**

  | Endpoint | Auth | Returns |
  |---|---|---|
  | `GET /health` | none | Liveness, project, whether the index is ready |
  | `GET /ready` | none | 200 when the index can serve, else 503 |
  | `GET /version` | none | Package version, Node version, platform |
  | `GET /status` | none | Index state: `indexing` (status, phase, `failures`, `updates`, `lastChecked`), workers, search host, `freshness` |
  | `GET /metrics` | none | Prometheus: query counts and latency, errors, index age, chunks per repo, vector-index health, quarantined repos, search host, merge poller |
  | `GET /admin/api/status` | when auth is on | `/status` plus version, uptime, and the `sideIndex` block (side index on) |
  | `POST /index` | when auth is on | Re-index on demand: `{"path": "...", "project"?: "...", "force"?: true}`. Refused with 409 while a run is going, and with 400 for a project other than the served one |
  | `/mcp` | when auth is on | The MCP endpoint (Streamable HTTP) |

- **Logs and tracing.** `CODE_SEARCH_STRUCTURED_LOGS=1` emits JSON log lines.
  Query text is kept out of traces unless you opt in with
  `CODE_SEARCH_TELEMETRY_RECORD_QUERIES=1`.

---

## Supported languages

| Support | Languages / files |
|---|---|
| AST chunking, code graph, cross-repo signals | TypeScript, TSX, JavaScript, Python, Go, Java, Rust, PHP |
| Indexed for search | the above, including `.mjs`, `.cjs`, `.mts` and `.cts`, plus shell (`.sh`, `.bash`), YAML, Terraform/HCL, TOML, `Dockerfile`, `Makefile`, `Jenkinsfile` |

`.gitignore` is respected, and `node_modules`, `dist`, `build`, `vendor`,
`.next`, `__pycache__`, `.git` and similar directories are skipped.

---

## Requirements

- **Node.js 20 or newer** and **git**.
- An embedder (Ollama, or a hosted provider's API key), unless you only use
  `search_exact` and the graph tools.
- For `grep_code`: `zoekt-webserver` serving a shard directory (and, for
  `ref`, a second one plus `zoekt-git-index`). Build both binaries with
  `scripts/build-zoekt.sh` from the source repository (needs Go).
- For `list_commits`, refs other than the default branch and the merge
  poller: GitHub credentials (a GitHub App or a token).
- For repo profiles and the service mesh: an LLM (`CODE_SEARCH_LLM_MODE`).
- For the `github:` source: the `gh` CLI (logged in) or `GITHUB_TOKEN`.

---

## Upgrading to 2.0.0

2.0.0 depends on `@esankhan3/anvil-knowledge-core` 1.0.0 and adds the file
tools, `grep_code`, refs, freshness, the side index and the search host
settings above. Everything new is opt-in and **off by default**, so a server
that sets none of the new variables serves the same 17 tools as before (their
text output changed, see below).

**Breaking and behaviour changes**

- **One full walk of every repo on the first run.** `.mjs`, `.cjs`, `.mts` and
  `.cts` files are now indexed. Because the set of indexable files changed,
  each repo gets one full walk on its next update (the log says "indexable
  file types changed"), since an unedited file that just became indexable would
  never be visited otherwise. Files whose content is unchanged are not
  re-chunked or re-embedded, but plan for a slower first run on a large
  corpus.
- **`/status` no longer has `indexing.history`.** It is replaced by
  `indexing.failures`, `indexing.updates` and `indexing.lastChecked` (see
  [The side index](#the-side-index)). Update any monitor that read `history`.
- **Tool text changed.** Search, snippet and graph answers now include GitHub
  permalink lines when the clone's `origin` is a GitHub repo, and a note on
  results from a quarantined repo. `list_repos` lines carry the GitHub repo,
  branch, commit and push time when known. Parsers of the old text need
  updating.
- **New dependency:** `@grpc/grpc-js` (to talk to Zoekt).
- **New metrics** appear on `/metrics`: `code_search_side_quarantined_repos`,
  the `code_search_search_host_*` gauges, and `poller_*` when the poller runs.

**What to do**

1. Upgrade `@esankhan3/code-search-mcp` and expect the first index run to walk
   every repo once.
2. To use the file tools, set `CODE_SEARCH_FILE_TOOLS=1`; add Zoekt and the
   `CODE_SEARCH_ZOEKT_*` settings for `grep_code`, and the `CODE_SEARCH_REF_*`
   settings and GitHub credentials for `ref`.
3. To keep results fresh, set `CODE_SEARCH_FRESH_CLONES=1` with
   `CODE_SEARCH_MERGE_POLL_SECONDS` and `CODE_SEARCH_INDEX_ON_CHANGE_MINUTES`,
   and consider `CODE_SEARCH_SIDE_INDEX=1`.

No tool or setting was removed.

---

## Design principles

- **Multi-repo first.** The interesting questions cross repository
  boundaries, so the index, the graph and the tools all do too.
- **Scale by doing less.** Every index cycle costs in proportion to what
  changed, not to the size of the corpus. Every query tier is index-backed.
  Every graph traversal is bounded.
- **Never silently wrong.** An embedder mismatch is a hard error. Truncated
  traversals say they were truncated. Stale repos say they are stale. Bad
  tool arguments return the reason.
- **Local by default, shared when you want.** The same binary serves one
  laptop over stdio or a whole team over HTTP.
- **Few moving parts.** Embedded LanceDB and SQLite, no database server to
  run, a hand-rolled HTTP layer and zero-dependency metrics. Zoekt runs only
  if you want `grep_code`.

---

## Development

This package lives in a monorepo alongside its retrieval engine,
`@esankhan3/anvil-knowledge-core`.

```sh
npm install                                        # at the repo root
npm -w @esankhan3/anvil-knowledge-core run build
npm -w @esankhan3/code-search-mcp run build        # esbuild bundle → dist/
npm -w @esankhan3/code-search-mcp test
npm -w @esankhan3/code-search-mcp run smoke        # end-to-end, needs Ollama with bge-m3
```

Internals: [ARCHITECTURE.md](./ARCHITECTURE.md). Retrieval engine:
[knowledge-core](../knowledge-core/README.md).

## License

[MIT](./LICENSE)
