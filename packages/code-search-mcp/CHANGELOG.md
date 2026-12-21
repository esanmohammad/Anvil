# Changelog

## 2.1.1 - 2026-12-21

### Fixed

- Installation tokens request read-only `contents`, `metadata`, `pull_requests`
  and `issues`, limited to what the installation grants (read from
  `GET /app/installations/{id}` at every token mint, so a permission added
  or removed on GitHub applies at the next token, within about an hour), so
  `get_commit_pull_requests` and `get_pull_request` work. A refused token
  request (HTTP 422) re-reads the grants and retries with what is granted,
  at worst `contents` and `metadata`. An installation logs which optional
  permissions it lacks, once per change.
- `get_pull_request` without `issues: read` still returns the pull request;
  the closing-issues and references sections become one line each saying the
  token lacks `issues: read`. Without `pull_requests: read` both tools explain
  the missing permission.

## 2.1.0 - 2026-12-21

Depends on `@esankhan3/anvil-knowledge-core` 1.0.2.

### Added

- History tools, listed and served only with `CODE_SEARCH_FILE_TOOLS=1`
  (like `list_commits`; they need GitHub credentials):
  - `get_line_history`: the commits that changed given lines of a file,
    newest first, with the changed lines of each. First-parent history
    (like `git log --first-parent -L`), renames followed, bounded by
    `maxCommits`, a scan limit and an output cap; the answer says how to
    continue when it stops early.
  - `get_commit_pull_requests`: the pull requests of 1-50 commits, with
    state, merge date, base branch and labels, in one GraphQL call.
  - `get_pull_request`: one pull request in full (description, labels,
    reviews, size, closing and referenced issues, ticket keys, changed
    files).
- `read_file` answers carry a `Commit: <sha> · <date>` line naming the commit
  they were read from.

## 2.0.1 - 2026-12-21

Depends on `@esankhan3/anvil-knowledge-core` 1.0.2.

### Added

- The search tools' `languages` filter accepts C#, Ruby and Kotlin (and
  `Gradle Kotlin DSL`), which knowledge-core 1.0.2 now indexes.

### Fixed

- `list_tree` and `read_file` show only the files git tracks at the commit
  being served (default branch or a `ref`). Untracked or ignored files in a
  clone's working tree are treated as not existing: not listed, not counted
  against `maxEntries`, and `read_file` answers "Not found" for them. Where git
  cannot give the list (not a repository, no commit), the working tree is
  listed as before.

## 2.0.0 - 2026-12-16

Depends on `@esankhan3/anvil-knowledge-core` 1.0.0.

### Added

- File and literal-search tools, listed and served only with
  `CODE_SEARCH_FILE_TOOLS=1` (off by default): `read_file`, `list_tree`,
  `grep_code` (exact text and RE2 regex search through Zoekt) and
  `list_commits` (live from GitHub).
- `ref` on `read_file`, `list_tree` and `grep_code`: a branch, tag or commit,
  fetched on first use into a ref cache (`CODE_SEARCH_REF_CACHE_DIR`).
- `languages` and `paths` filters on `search_code`, `search_semantic` and
  `search_exact`; `sort` and `direction` on `list_repos` (listed with the file
  tools on).
- GitHub permalink lines on search, snippet, graph, `read_file` and
  `list_tree` answers when a clone's `origin` is a GitHub repo.
- Freshness, all off by default: versioned clones
  (`CODE_SEARCH_FRESH_CLONES=1`), a merge poller
  (`CODE_SEARCH_MERGE_POLL_SECONDS`, `INDEX_ORGS`), index on change
  (`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES`), and the
  `code-search-mcp clone-update` command.
- Side index (`CODE_SEARCH_SIDE_INDEX=1`, off by default): changed repos are
  written to a small side table and published atomically; daily fold-in into
  the main table (`CODE_SEARCH_FOLD_WINDOW`, `CODE_SEARCH_SIDE_MAX_ROWS`,
  `CODE_SEARCH_FOLD_DISK_FACTOR`); a repo that fails verification is
  quarantined at its last good commit instead of blocking the publish.
- Search host (`CODE_SEARCH_SEARCH_HOST=1`, with its cache and concurrency
  settings) and swap warm-up (`CODE_SEARCH_SWAP_WARMUP=1`).
- Status: `indexing.failures`, `indexing.updates` and `indexing.lastChecked`
  on `/status` and `/admin/api/status`; a `sideIndex` block on
  `/admin/api/status`; quarantined repos in `index_status` and in search
  notes.
- Metrics: `code_search_side_quarantined_repos`, `code_search_search_host_*`,
  and `poller_cycles_total`, `poller_swaps_total`, `poller_visible_seconds`
  when the poller runs.
- `.mjs`, `.cjs`, `.mts` and `.cts` files are indexed.
- Dependency: `@grpc/grpc-js`.

### Changed

- **The first index run after the upgrade walks every repo once**, because the
  set of indexable files changed. Unchanged files are not re-chunked or
  re-embedded.
- **`indexing.history` is removed** from `/status` and `/admin/api/status`; use
  `failures`, `updates` and `lastChecked`.
- Search, snippet, graph and `list_repos` answers include GitHub links and
  repo details when known, and a note on results from a quarantined repo.

### Removed

- Nothing: no tool and no setting was removed.
