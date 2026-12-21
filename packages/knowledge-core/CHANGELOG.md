# Changelog

## 1.0.2 - 2026-12-21

### Added

- C# (`.cs`), Ruby (`.rb`, `.rake`) and Kotlin (`.kt`, `.kts`) symbol extraction
  with tree-sitter: namespaces, classes, interfaces, structs, enums, records,
  modules, methods (Ruby `def self.x` included), properties, functions and
  objects become entities and chunk boundaries, with imports, calls, type
  references and inheritance in the AST graph. These files were not indexed
  before, so exact-symbol search could not find their definitions. The Kotlin
  grammar is vendored in `grammars/` (tree-sitter-kotlin 1.1.0, MIT, licence
  beside it), so installing needs no native build. C# also yields constructors,
  fields, events and delegates, Kotlin typealiases, and Ruby methods after
  `private` / `protected` are marked not exported.

### Changed

- tree-sitter parsing has a budget per file: 1.5 s, and source over 2,000,000
  characters is not parsed. A file over either is split by the regex
  extraction instead (a warning once per file; `treeSitterFallbackCount()`
  counts them). A grammar can be quadratic on generated code (Kotlin: 4,000
  one-line classes take 3 s). A grammar that failed to load is no longer retried
  for every file.
- Over the AST graph's 5,000-file cap, files of the earlier languages are
  taken before C#, Ruby and Kotlin files.
- Files of those languages are re-split once after upgrading: the set of
  indexable files changed (`SOURCE_SET_VERSION` 3), so each repo gets one full
  walk, and only files that were not indexed before are chunked and embedded.
  Unchanged files of every other language keep their chunks and vectors.

## 1.0.1 - 2026-12-19

### Fixed

- Side index: the first run over a main table built by an older writer failed
  verification (`chunks_side lacks index entityName_idx`) and published nothing.
  The scalar indexes skipped any column that already had an index of any kind,
  so `entityName`, which also carries the trigram full-text index, never got its
  btree on new tables. Only a scalar index now counts: new tables, including the
  side table, get `entityName_idx` like older mains.

## 1.0.0 - 2026-12-16

First stable release.

### Added

- Side index (`CODE_SEARCH_SIDE_INDEX=1`, off by default): an index run writes
  changed repos into a small side table and publishes a manifest atomically;
  readers merge main and side at pinned versions, with BM25 scored on the
  statistics of both. Daily fold-in by window, size or deletions, behind a disk
  budget; per-repo quarantine; rollback of unpublished writes; version cleanup.
  Exports: `sideIndexOn`, `sideIndexStatus`, `sideIndexFoldDue`,
  `sideQuarantine`, `readSideManifest`, `decideFold`, `foldWindows` and related
  types.
- Search host snapshots: an optional `snapshot` request field, a `snapshot` op
  and the `snapshot-gone` error; `SnapshotGoneError`. Swap warm-up
  (`CODE_SEARCH_SWAP_WARMUP=1`) with a stored `warmup_set.json`.
- `HybridRetriever.retrieve` option `filter` (a SQL predicate);
  `RetrieveOptions` and `RetrieverSnapshot`.
- `VectorStorePort.fileChunkRanges`; a `repo_commits` table in the system graph
  (the commit each repo's graph was built from); `loadProfilesByRepo`.
- `.mjs`, `.cjs`, `.mts` and `.cts` files are indexed (as JavaScript and
  TypeScript). `SOURCE_SET_VERSION` (now 2) is recorded per repo in
  `index_meta.json` as `sourceSetVersion`.
- Atomic JSON writes for index metadata, so a killed run never leaves a
  truncated `index_stats.json`.

### Changed

- **Every repo gets one full walk on its next update** after upgrading from an
  earlier release (its `index_meta.json` has no `sourceSetVersion`). Unchanged
  files are not re-chunked or re-embedded.
- **Port interfaces grew.** Code that implements `VectorStorePort` must add
  `fileChunkRanges`, accept an optional `filter` in `getChunksByEntity` and
  options in `optimizeIndexes`. The graph store gains `repoCommits` and
  `setRepoCommits`.

### Deprecated

- Provider classes still read vendor environment variables (`MISTRAL_API_KEY`,
  `OPENAI_API_KEY`, `VOYAGE_API_KEY`, `COHERE_API_KEY`, `OLLAMA_HOST`) when the
  config gives no credential, with a one-time stderr warning. The warning says
  these reads are removed in 1.0; they are still present in 1.0.0. Pass
  credentials through the config.
