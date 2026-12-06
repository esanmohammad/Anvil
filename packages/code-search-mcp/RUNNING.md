# Running code-search-mcp

A step-by-step guide, from a first local index to a shared team server.
Steps 1–5 take about ten minutes; the rest are optional.

1. [Install](#1-install)
2. [Choose an embedder](#2-choose-an-embedder)
3. [Index your code](#3-index-your-code)
4. [Search from the terminal](#4-search-from-the-terminal)
5. [Connect an MCP client](#5-connect-an-mcp-client)
6. [Keep the index fresh](#6-keep-the-index-fresh)
7. [Run a team server](#7-run-a-team-server)
8. [Run it in Docker](#8-run-it-in-docker)
9. [Stateless deployments (object storage)](#9-stateless-deployments-object-storage)
10. [Check, tune and troubleshoot](#10-check-tune-and-troubleshoot)
- [Configuration reference](#configuration-reference)

---

## 1. Install

You need **Node.js 20+** and **git**. For indexing a GitHub organization you
also need the [`gh` CLI](https://cli.github.com) (logged in) or a
`GITHUB_TOKEN`.

```sh
npm install -g @esankhan3/code-search-mcp
code-search --help
```

You get three commands from one install:

| Command | Role |
|---|---|
| `code-search` | CLI: `index`, `query`, `status`, `reset`, `serve`, `mcp`, `daemon` |
| `code-search-mcp` | MCP server: local stdio, HTTP team server, or remote proxy |
| `code-search-daemon` | Long-running indexer that watches files and re-indexes on change |

---

## 2. Choose an embedder

Chunks are embedded once at index time; queries are embedded at search time.
With the default `auto` provider, the first available option wins:

| Option | Setup |
|---|---|
| **Ollama (local, offline)** | `brew install ollama` (or see ollama.com), `ollama serve`, `ollama pull bge-m3` |
| **OpenAI** | `export OPENAI_API_KEY=…` |
| **Voyage** | `export VOYAGE_API_KEY=…` |
| **Mistral Codestral Embed** | `export MISTRAL_API_KEY=…` |
| **Any OpenAI-compatible server** | `export CODE_SEARCH_EMBEDDING_BASE_URL=http://host:port` (no `/v1`: requests go to `<base>/v1/embeddings`; plus `_MODEL`, `_DIMENSIONS`, `_API_KEY`, `_HEADERS` as needed) |
| **Gemini** | `export GEMINI_API_KEY=…`, or a logged-in Gemini CLI |

To be explicit instead of relying on detection:

```sh
export CODE_SEARCH_EMBEDDING_PROVIDER=openai
export CODE_SEARCH_EMBEDDING_MODEL=text-embedding-3-small
export CODE_SEARCH_EMBEDDING_DIMENSIONS=1536
```

> **An index is tied to its embedder.** The provider, model and dimensions
> are recorded at index time, and searching with a different embedder fails
> with an error rather than returning nonsense. To switch embedders,
> `code-search reset --project <name>` and index again.

**Reranker (optional).** After fusion, the top results can be re-scored by a
cross-encoder. The default is Ollama with `qwen2.5-coder:7b`
(`ollama pull qwen2.5-coder:7b`); `cohere`, `voyage` and `openai-compatible`
also work. On a machine without it, turn it off. Search falls back to the
fused order either way.

```sh
export CODE_SEARCH_RERANKER_PROVIDER=none
```

---

## 3. Index your code

Point it at one repository or at a folder that contains many. Each git
repository underneath becomes a repo in the index.

```sh
code-search index ~/code --project acme
```

- **Project.** `--project` names the index. Without it the project is
  named after the folder (`code` here). Use the same name everywhere
  (CLI, MCP client, server) so they all share one index.
- **Re-runs are incremental.** Only repositories whose commit or
  uncommitted edits changed are re-processed, and only changed chunks are
  re-embedded. Add `--force` to rebuild from scratch.
- **Where indexes live.** `~/.anvil/knowledge-base/<project>/`. Change it
  with `CODE_SEARCH_DATA_DIR` or `--storage.data-dir`.

**A GitHub organization:** the MCP server can clone and refresh repositories
itself. The pattern is a glob over repository names and is optional.

```sh
gh auth login                       # or export GITHUB_TOKEN=…
code-search-mcp --local "github:my-org/api-*" --project acme
```

Clones go to `~/.code-search/<org>/`.

**What gets indexed:**
- TypeScript, TSX, JavaScript, Python, Go, Java, Rust and PHP, with
  AST-aware chunks and the code graph.
- Shell, YAML, Terraform/HCL, TOML, `Dockerfile`, `Makefile` and
  `Jenkinsfile`, indexed for search.
- `.gitignore` is respected, and `node_modules`, `dist`, `build`, `vendor`
  and similar directories are skipped. Add your own with
  `indexing.ignore_patterns`.

---

## 4. Search from the terminal

```sh
code-search query --project acme "where do we refresh OAuth tokens"
code-search query --project acme "TokenRefresher" --mode bm25 --top-k 5
code-search query --project acme "rate limit" --repo billing --repo gateway --format json
code-search status --project acme
```

| Flag | Meaning |
|---|---|
| `--mode hybrid` (default) | All retrieval tiers, fused, plus graph expansion |
| `--mode vector` | Semantic only |
| `--mode bm25` | Literal: identifiers, partial names, error strings; no embedder needed at query time |
| `--repo <name>` | Restrict to repositories (repeatable) |
| `--format text\|json\|jsonl` | Output format |
| `--top-k N` | Number of results |

`status` prints where the index lives, chunk and repository counts, the
embedder, the last index time and whether a daemon is running.

---

## 5. Connect an MCP client

**Claude Code:**

```sh
claude mcp add code-search -- code-search-mcp --local ~/code --project acme
```

**Claude Desktop** (`claude_desktop_config.json`) or **Cursor**
(`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "code-search": {
      "command": "code-search-mcp",
      "args": ["--local", "/Users/me/code", "--project", "acme"],
      "env": { "CODE_SEARCH_RERANKER_PROVIDER": "none" }
    }
  }
}
```

In this mode the server builds the index on first start if there isn't one,
then serves over stdio. Try asking your agent:

- *"Use code-search to find where webhook retries are scheduled."*
- *"Who calls `chargeCustomer`? Include other repositories."*
- *"What would break if I changed `packages/auth/session.ts`?"*

> Don't run a stdio server and a `code-search-daemon` on the same project at
> the same time. Each one writes the index.

---

## 6. Keep the index fresh

Pick one writer per project:

| Option | How | Best for |
|---|---|---|
| **Daemon** | `code-search-daemon --workspace ~/code` | A developer machine. It watches files, debounces bursts, and re-indexes after each burst. `code-search query` uses it automatically. |
| **Scheduled re-index** | `CODE_SEARCH_REINDEX_INTERVAL=30m` (or `1h`, `6h`) on a server | Team servers. Runs in the background and skips a tick if an index is already running. |
| **On demand** | `POST /index` on a server, or re-run `code-search index` | CI after merges, or manual refreshes |

The daemon names its project after the workspace folder and listens on
`<dataDir>/daemon/<project>.sock`. A second daemon for the same project
refuses to start.

---

## 7. Run a team server

One index, shared by everyone over Streamable HTTP:

```sh
export CODE_SEARCH_AUTH_API_KEYS="key-for-alice,key-for-bob"
export CODE_SEARCH_REINDEX_INTERVAL=30m
code-search-mcp --serve ~/code --project acme --auth api-key --port 3100
```

- **Startup.** The port is bound before the first index runs. `/health`
  answers immediately, and `/ready` returns 503 until the index can serve.
- **MCP endpoint.** `http://<host>:3100/mcp`, stateless: any request can go
  to any process.
- **Binding.** Without auth the server binds to `127.0.0.1` only. With auth
  it binds `0.0.0.0`.

**Connect clients directly over HTTP:**

```sh
claude mcp add --transport http code-search http://search.example.internal:3100/mcp \
  --header "Authorization: Bearer key-for-alice"
```

…or through the **remote proxy**, which works for any stdio-only client:

```json
{
  "mcpServers": {
    "code-search": {
      "command": "code-search-mcp",
      "args": ["--remote", "http://search.example.internal:3100"],
      "env": { "CODE_SEARCH_API_KEY": "key-for-alice" }
    }
  }
}
```

**Auth options:**

| Mode | Settings |
|---|---|
| `none` | Local use only; binds to `127.0.0.1` |
| `api-key` | `CODE_SEARCH_AUTH_API_KEYS` (comma-separated). Clients send `Authorization: Bearer <key>` |
| `jwt` | `CODE_SEARCH_AUTH_JWT_SECRET` (HS256), optional `CODE_SEARCH_AUTH_JWT_ISSUER`. `exp` is required; scopes come from the `scope` claim |

**Scale across cores:** `CODE_SEARCH_WORKERS=4` forks four HTTP workers on
the same port. The primary process owns all indexing and runs each index in
a child process, so a heavy run never slows the primary down, and a run that
dies (killed for memory, say) fails alone: the workers keep serving and the
next run retries. That child is the kernel's first pick when memory runs out
(`oom_score_adj` 1000), so it dies before a worker or the primary. Workers only
serve; right after each index, one worker at a time, each builds a search for
the new index and swaps it in, answering with the old one until then. Status,
readiness and rate limits are consistent across workers. Each process (the
running index and every worker) has its own LanceDB cache, up to about 7 GB by
default; `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` caps it per process (a worker's
old and new search share it). `/admin/api/status` lists every worker's memory
(`workers`: rss, heapUsed, external, arrayBuffers, reported every 5 s).

**Memory model and the search host (`CODE_SEARCH_SEARCH_HOST=1`):** with the
default layout every worker opens the index itself, so each holds its own
LanceDB cache plus LanceDB's native memory outside it (index partitions
copied during queries, allocator fragmentation): several GB per worker on a
large index, and the same index data up to N times. With
`CODE_SEARCH_SEARCH_HOST=1` (cluster mode only; ignored otherwise; off by
default) the primary starts one search host before the workers, and the
workers send it their index queries over a local socket
(`<tmp>/csm-search-<pid>.sock`). Only the host opens the index for searches:
one cache (its size is set below), one copy of the native memory, and at
most 32 queries at once (8 of them vector queries; more wait in a queue), so
memory stays bounded under load and more RAM is left to the operating system's file cache. Index runs still write in
their own process. After each run the host moves to the new index before the
workers swap in their new search. As the workers do without the host, it also
follows the index generation a run bumps before it writes the run's vectors
(checked every 30 s), so during a run it can serve part of them. If the
host dies (killed for memory, say) the primary restarts it within 1–10 s
(a host that hangs, answering no status request for about 15 s, is killed
and restarted the same way);
searches wait for it up to 10 s and are retried once, then fail with `search
temporarily unavailable` (workers never fall back to opening the index
themselves, which would multiply memory just when it ran out). Status and
`/metrics` show the host: `searchHost` in `/admin/api/status` (up, restarts,
memory, cache size, queries in flight and queued, queue wait) and the
`code_search_search_host_*` gauges.

| Setting | Default | Effect |
|---|---|---|
| `CODE_SEARCH_SEARCH_HOST` | off | `1` runs the search host (cluster mode only) |
| `CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES` | `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` | The host's LanceDB cache, in bytes. Index runs keep `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES`. `searchHost.stats.cache.maxBytes` in `/admin/api/status` shows the size in use. |

The host starts with `MALLOC_ARENA_MAX=4` (glibc's malloc arenas, Linux);
the primary, the workers and the index runs keep the environment as it is.
Setting `MALLOC_ARENA_MAX` in the environment replaces the 4, for every
process of the server, the index runs included.
`searchHost.stats.mallocArenaMax` shows the value in use. In the load
test below, 4 arenas cut the host's memory by about 60% and lowered its
throughput by about 30%.

Recommended on a 31 GB VM with `CODE_SEARCH_WORKERS=4` (one 4 GiB cache
instead of four of 2 GiB; index runs keep 2 GiB):

```
CODE_SEARCH_SEARCH_HOST=1
CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES=4294967296
CODE_SEARCH_STORAGE_CACHE_MAX_BYTES=2147483648
```

**Rollback:** remove `CODE_SEARCH_SEARCH_HOST=1` and restart; nothing on
disk changes, and `CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES` is ignored
without it.

**Load test** (`scripts/load-test-search-host.mjs`):

- Linux with glibc, in Docker (12 CPUs, 8 GB).
- 100k rows × 1536 dims, IVF_FLAT with 67 partitions, nprobes 7.
- A 100 MB cache per process and 2 workers. With 4 workers and the host
  off, the server ran out of memory.
- N concurrent `search_code` clients.
- Modes ran 1–4 times. A mode with two or more runs ran in both orders; the
  ranges cover every run.

| | Runs | p95 ms at N = 1 / 4 / 8 / 16 / 32 | req/s, N ≥ 8 | RSS MiB, workers + host |
|---|---|---|---|---|
| Host off | 4 | 84–94 / 111–125 / 157–197 / 345–392 / 622–810 | 55–72 | 5,700–6,800 |
| Host on, default arenas | 4 | 73–84 / 100–133 / 152–191 / 337–392 / 637–776 | 47–61 | 3,500–4,300 |
| Host on, 2× host cache | 1 | 69 / 94 / 161 / 343 / 994 | 44–58 | 3,500–3,800 |
| Host on, `MALLOC_ARENA_MAX=4` (as shipped) | 2 | 58–68 / 107–118 / 227–230 / 430–469 / 881–887 | 40–43 | 1,500–1,800 |
| Host on, `MALLOC_ARENA_MAX=8` | 2 | 53–63 / 89–121 / 173–183 / 349–357 / 722–908 | 46–55 | 1,600–1,900 |

The target was p95 within 50 ms of the host-off figure for N ≤ 16, with
less memory. The host with glibc's default arenas meets it in every run.
With `MALLOC_ARENA_MAX=4`, as shipped, p95 rose by 70–124 ms at N = 8–16
for about 60% less host memory. A limit of 8 kept most of the memory
saving at the latency of the default arenas. Set in the environment, it
also applies to the index runs, which were not measured.

**Per-project access and quotas:** create
`<dataDir>/projects/acme/project.yaml`:

```yaml
scopes: [team-payments]        # JWT scope required ("*" = admin; API keys are admin)
quotas:
  max_queries_per_minute: 60   # per caller, sliding window, 429 + Retry-After
```

**Endpoints:**

| Endpoint | Purpose |
|---|---|
| `POST /mcp` | MCP (Streamable HTTP) |
| `GET /health` | Liveness |
| `GET /ready` | 200 once the index can serve |
| `GET /status` | Indexing phase and recent history |
| `GET /version` | Version info |
| `GET /metrics` | Prometheus: queries, latency, errors, index age, chunks per repo, vector-index health, search host (when on) |
| `GET /admin/api/status` | JSON status (auth required when auth is on) |
| `POST /index` | `{"path": "/repos", "force": false}` re-indexes the served project (409 if one is running) |

---

## 8. Run it in Docker

`Dockerfile.all-in-one` builds a self-contained image. It contains Node, the
published package, Ollama with `bge-m3` (embedder) and `qwen2.5-coder:7b`
(reranker) pre-pulled, and the `gh` CLI. Expect about 7 GB, mostly model
weights.

```sh
docker build -f Dockerfile.all-in-one -t code-search-mcp:all .

# Index and serve a folder of repositories
docker run --rm -it -p 4000:4000 \
  -e PROJECT_NAME=acme -e INDEX_TARGET=/repos \
  -v ~/code:/repos:ro \
  -v code-search-data:/data -v code-search-models:/var/lib/ollama \
  code-search-mcp:all

# Index a GitHub organization instead
docker run --rm -it -p 4000:4000 \
  -e PROJECT_NAME=acme -e INDEX_TARGET=github:my-org -e GITHUB_TOKEN \
  -v code-search-data:/data -v code-search-models:/var/lib/ollama \
  code-search-mcp:all
```

- **What to index.** `INDEX_TARGET` is a path, `github:<org>[/<pattern>]`,
  or `none` to serve an existing `/data` volume without indexing.
- **Endpoints.** The MCP endpoint is `http://localhost:4000/mcp`.
- **Auth.** The image starts with auth off. Set
  `CODE_SEARCH_AUTH_MODE=api-key` and `CODE_SEARCH_AUTH_API_KEYS` before
  exposing it beyond your machine.

---

## 9. Stateless deployments (object storage)

By default everything lives on local disk under the data directory. For
pods without persistent volumes, move the stores out:

| Store | Setting |
|---|---|
| Vectors and search indexes (LanceDB) | `CODE_SEARCH_STORAGE_VECTOR_URI=s3://bucket/prefix`, with `CODE_SEARCH_STORAGE_S3_ENDPOINT`, `CODE_SEARCH_STORAGE_S3_REGION` (any label works for MinIO) and `CODE_SEARCH_STORAGE_S3_ALLOW_HTTP=true` for plain-HTTP endpoints. Credentials come from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`. Path-style addressing is used, as MinIO needs. |
| Chunks, graphs, profiles, metadata | `CODE_SEARCH_STORAGE_BLOB_BACKEND=mongo`, `CODE_SEARCH_STORAGE_MONGO_URI`, `CODE_SEARCH_STORAGE_MONGO_DB` |
| Local cache | `CODE_SEARCH_STORAGE_CACHE_DIR`, where readers pull the system graph (an `emptyDir` is fine). `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` bounds LanceDB's in-memory cache. |

Run **exactly one writer per project**: a server with
`CODE_SEARCH_REINDEX_INTERVAL`, or a scheduled `code-search index` job. Run
any number of read-only servers with `CODE_SEARCH_AUTO_INDEX=false`.
Readers notice a new index generation within about 30 seconds and reopen it.

---

## 10. Check, tune and troubleshoot

**See what it's actually using:**

```sh
code-search --print-config          # resolved config, secrets redacted
code-search status --project acme   # index location, counts, embedder, daemon
```

From an agent, the `index_status` tool reports chunks per repo, the
embedder, the last index time and vector-index health: unindexed rows and
the auto-calibrated IVF partitions probed per query.

**Probes per query (`nprobes`) are set automatically.** The indexer measures
vector recall@10 against an exact search at rising probe counts and picks the
knee: the fewest probes with recall of at least 0.90 where doubling them
would add less than 2 points, and never more than the fewest that reach
0.95. It recalibrates only when something changed: every 10% of rows
written, after each retrain (by default at 30% of rows written), and when the
method or the query file changes. A restart or deploy on its own does not
recalibrate (at org scale a calibration reads the index for ~18 min). Until a calibration has run, queries use 150 probes. The index log
line shows the choice and the recall curve, e.g.
`nprobes=150 (target, recall@10 0.960 on 16 real queries, …; curve … 104:0.93/… 150:0.96/… 210:0.96/…)`.

Calibrate on real queries for the best fit: put a JSON array of search
queries your users type (natural language and identifiers, ideally 50 or
more) in `<dataDir>/kb/<project>/calibration_queries.json`, e.g.
`["retry failed webhook deliveries with backoff", "RetryPolicy", "unsubscribe handler"]`.
The next index run recalibrates on them, and again whenever the file changes;
each server start then measures afresh, so the count can also go down.
Without it, query-like texts sampled from the code are used; short
identifiers among them make that sample harder than typical queries, so it
tends to pick more probes than real queries need, and between retrains a
recalibration can only raise the count.

`CODE_SEARCH_VECTOR_NPROBES` pins a count and overrides all of this; the log
line then also shows the recall at the pinned count. Remove it to go back to
the automatic value.

**Common problems:**

| Symptom | Fix |
|---|---|
| `No embedding provider available` | Start Ollama and `ollama pull bge-m3`, or set an API key (step 2). |
| Error about an embedding provider, model or dimension mismatch | The index was built with another embedder. Use the original settings, or `code-search reset --project <name>` and re-index. |
| `Ollama reranker model … returned empty content` | Pull `qwen2.5-coder:7b`, choose another reranker, or set `CODE_SEARCH_RERANKER_PROVIDER=none`. |
| The CLI and the MCP client see different results | They're using different project names. Pass the same `--project` to both. |
| Exit status 2 at startup | An unknown flag or invalid value. The message names it. |
| `/ready` stays 503 | The first index is still running. Watch `GET /status` or the server log. |
| Searches fail with `search temporarily unavailable` | The search host (`CODE_SEARCH_SEARCH_HOST=1`) was down for more than 10 s. Check `searchHost` in `/admin/api/status` (`up`, `restarts`) and the log's `Search host … exited` lines; a host killed for memory restarts on its own. To go back to per-worker search, remove the flag and restart. |
| Slow natural-language queries under load on a very large index | Add real queries in `calibration_queries.json` (see above), so the automatic count fits them. If still too slow, cap probes per query with `CODE_SEARCH_VECTOR_NPROBES` (e.g. 10–15% of the partition count shown by `index_status`): this trades recall for throughput, and the index log shows how much. |

**Start over:** `code-search reset --project acme` deletes that project's
index. Nothing outside `<dataDir>/<project>` is touched.

---

## Configuration reference

Precedence, lowest to highest:
1. built-in defaults
2. `~/.code-search/config.yaml`
3. `<workspace>/.code-search.yaml`
4. `CODE_SEARCH_*` environment variables
5. CLI flags

Every setting is also a flag: `--<dotted.path> <value>`, e.g.
`--retrieval.max-chunks 12` or `--no-indexing.auto-index`.

### Embedding and reranking

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `EMBEDDING_PROVIDER` | `auto` | `auto`, `ollama`, `openai`, `voyage`, `codestral`, `openai-compatible`, `gemini-oauth`, `custom` |
| `EMBEDDING_MODEL` / `EMBEDDING_DIMENSIONS` | per provider / `1024` | Model and vector size |
| `EMBEDDING_API_KEY` / `EMBEDDING_BASE_URL` | none | Credentials and endpoint |
| `EMBEDDING_HEADERS` | none | Extra headers on every `openai-compatible` embedding request, as `Name=value,Name2=value2` — e.g. `CF-Access-Client-Id=…,CF-Access-Client-Secret=…` for a gateway behind Cloudflare Access. They never replace the API key's `Authorization` |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama endpoint |
| `RERANKER_PROVIDER` | `ollama` | `ollama`, `cohere`, `voyage`, `openai-compatible`, `custom`, `none` |
| `RERANKER_MODEL` / `RERANKER_API_KEY` / `RERANKER_BASE_URL` | `qwen2.5-coder:7b` for Ollama | Reranker settings |

### Retrieval

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `RETRIEVAL_MAX_CHUNKS` / `RETRIEVAL_MAX_TOKENS` | `8` / `12000` | Size of each answer |
| `VECTOR_NPROBES` | auto-calibrated (150 until calibrated) | Fixed IVF partitions probed per query |
| `RRF_K` | `10` | Rank-fusion constant |

### Indexing and storage

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `DATA_DIR` | `~/.anvil/knowledge-base` | Index root |
| `AUTO_INDEX` | `true` | Build the index on server start if missing |
| `REINDEX_INTERVAL` | `0` (off) | `30m`, `1h`, `6h` |
| `INDEXING_DEBOUNCE_MS` | `500` | Daemon watcher debounce |
| `CHUNKING_MAX_TOKENS` | `500` | Chunk size cap |
| `INDEX_CONCURRENCY` | auto | Repositories processed in parallel |
| `VECTOR_RETRAIN_RATIO` | `0.3` | Retrain the vector index once rows written since its training reach this share of it (`0` = never) |
| `LANCE_RETENTION_HOURS` | `1` | How long superseded index versions are kept |
| `STORAGE_*` | local disk | See [step 9](#9-stateless-deployments-object-storage) |
| `SEARCH_HOST_CACHE_MAX_BYTES` | `STORAGE_CACHE_MAX_BYTES` | The search host's LanceDB cache in bytes; see [step 7](#7-run-a-team-server) |
| `GITHUB_TOKEN` | none | For `github:` sources |

### Server

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `3100` / `127.0.0.1` | Bind address |
| `AUTH_MODE` | `none` | `none`, `api-key`, `jwt` |
| `AUTH_API_KEYS` | none | Comma-separated keys |
| `AUTH_JWT_SECRET` / `AUTH_JWT_ISSUER` | none / `code-search-mcp` | JWT validation |
| `RATE_LIMIT_PER_MINUTE` | `100` | Per caller, sliding window |
| `WORKERS` | `1` | HTTP worker processes (2–16) |
| `SEARCH_HOST` | off | `1` runs one search host for all workers (with `WORKERS` > 1); see [step 7](#7-run-a-team-server) |
| `SERVER` / `API_KEY` | none | Remote-proxy target and key |

### LLM enrichment (optional)

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `LLM_MODE` | `none` | `api` or `cli` turns on LLM-written repository profiles and service-mesh inference |
| `LLM_PROVIDER` / `LLM_MODEL` / `LLM_API_KEY` / `LLM_BASE_URL` | `anthropic` / `sonnet` | The model that writes profiles and infers the service mesh. `anthropic` calls Anthropic's API (`ANTHROPIC_API_KEY` also works as the key). Any other provider (e.g. `openai-compatible`) posts to `<LLM_BASE_URL>/v1/chat/completions` with `LLM_MODEL` as is — an OpenAI-compatible endpoint or a gateway such as LiteLLM or OpenRouter. Give the base URL without `/v1` |
| `LLM_HEADERS` | none | Extra headers on every LLM API request, same `Name=value,…` format as `EMBEDDING_HEADERS` (passed to agent-core as `ANVIL_LLM_HEADERS`) |

### Observability

| Variable (`CODE_SEARCH_…`) | Default | Purpose |
|---|---|---|
| `STRUCTURED_LOGS` | `false` | One JSON object per log line |
| `TELEMETRY_RECORD_QUERIES` | `false` | Include query text in traces |
| `OTEL_ENDPOINT` / `OTEL_HEADERS` | none | OpenTelemetry export |
