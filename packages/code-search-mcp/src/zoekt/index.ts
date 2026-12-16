/**
 * grep_code's engine: exact literal and regex search over zoekt-webserver's
 * gRPC API. Self-contained: it knows Zoekt, not
 * the MCP server; the tool (argument schema, repo-name resolution, Markdown,
 * registration, metrics) is built on top of it.
 *
 * ## Use
 *
 *   const grep = new ZoektGrep(zoektGrepOptionsFromEnv());   // one per process
 *   try {
 *     const result = await grep.search(
 *       { pattern, regex, caseSensitive, repos: folders, paths, languages, contextLines },
 *       { signal },                                        // the MCP request's AbortSignal
 *     );
 *     const page = applyLimits(result, { maxResults, maxTokens, mode });
 *     // render page.totals (always the full totals), page.files[i].file / .lines,
 *     // page.truncated, result.unknownLanguages (ignored values, with suggestions)
 *   } catch (e) {
 *     if (e instanceof GrepError) return toolError(e.message);   // e.code says which
 *     throw e;
 *   }
 *   grep.close() on shutdown.
 *
 * ## Contracts
 *
 * ZoektGrep.search(query, { signal?, timeoutMs?, maxFiles? }): Promise<GrepResult>
 *   query.pattern       literal text (default) or, with regex: true, RE2 syntax as
 *                       Zoekt parses it (Go regexp/syntax, ClassNL|PerlX|UnicodeGroups:
 *                       ^/$ are line anchors, "." skips "\n", [^x] and \s match it).
 *                       Searched exactly as given: no trimming, quoting or escaping,
 *                       so "-x", quotes, backslashes, "$", backticks and newlines are
 *                       ordinary text. "" throws empty_pattern.
 *   query.caseSensitive default false; also applies to path globs. Zoekt's
 *                       case-insensitive matching folds a few non-ASCII letters
 *                       differently from unicode.ToLower (Turkish dotted I, long s):
 *                       pinned in zoekt-live.test.ts.
 *   query.repos         folder names, exact (already resolved by the caller); absent
 *                       or empty = every indexed repo. A folder Zoekt has not indexed
 *                       throws RepoNotIndexedError (repo_not_indexed, .repos).
 *   query.paths         globs relative to the repo root (glob.ts): "internal/" = all
 *                       under it, "**" crosses directories, "*" does not; \ escapes
 *                       ("app/\[id\]/"). Bad glob: InvalidPathGlobError.
 *   query.languages     names or aliases, case-insensitive ("Go", "golang", "ts",
 *                       "Go Module"); any of them. Unknown values are ignored and
 *                       listed in result.unknownLanguages with close names; if none
 *                       is known: UnknownLanguageError (unknown_language, .unknown).
 *   query.contextLines  0 to 5 (default 0), else invalid_argument.
 *   signal              cancels a queued or running search: GrepError aborted.
 *   timeoutMs           budget for the whole call, queue wait included (default
 *                       CODE_SEARCH_GREP_TIMEOUT_MS or 10,000).
 *   maxFiles            files the caller shows at most (grep_code: maxResults).
 *                       Zoekt first returns only that many (its best by score);
 *                       a second call fetches every file only at or below
 *                       RANKED_MAX_MATCHES (100,000) when the first did not
 *                       hold them all; above it, and at or below the cap,
 *                       the result is replyLimited (below). Above the cap
 *                       the reply is those files, never the whole answer, and
 *                       the reply limit cannot turn it into reply_too_large
 *                       (when even they are over it, one file is fetched).
 *                       At or below the cap, when every file is over the
 *                       reply limit (very long lines: minified code), the
 *                       result is replyLimited: at most maxFiles files of the
 *                       repos first by name, then path, as many as fit (the
 *                       same for every call, not Zoekt's ranking), totals
 *                       still exact (Zoekt's Stats, and List with the query
 *                       for the repos).
 *   Resolves with every matching file (GrepResult): totals exact up to the
 *   match cap (maxMatches, CODE_SEARCH_GREP_MAX_MATCHES, default 1,000,000);
 *   above it Zoekt stops early (searchOptions) and the result is capped:
 *   totals are lower bounds (> maxMatches) that vary between calls, and files
 *   a sample (each file whole: with maxFiles at most that many); grep_code
 *   states only "more than maxMatches" and shows the files as a sample. Files ordered by
 *   Zoekt's score desc, repo, path; skipped-at-index files ("NOT-INDEXED: ...")
 *   never appear. Rejects with GrepError, code one of:
 *     empty_pattern, invalid_argument (also a non-string entry in repos, paths
 *     or languages), invalid_regex (message = Zoekt's parser message),
 *     empty_match_regex (a valid regex Zoekt reduces to "every file", such
 *     as "(?:)": an answer with no match position; x{0} or x* still count
 *     their zero-width matches), unknown_language,
 *     invalid_path_glob, repo_not_indexed,
 *     zoekt_unavailable (server down; the next call reconnects), timeout
 *     (GrepTimeoutError: .partialTotals = lower bounds Zoekt had found, or null),
 *     index_incomplete (shards loading or crashed: retry), reply_too_large
 *     (Zoekt's answer is over maxReplyBytes, CODE_SEARCH_GREP_MAX_REPLY_BYTES,
 *     default 128 MiB: refused from its length prefix, unread; with maxFiles
 *     only when one match alone is over it, or one file above the cap), zoekt_error,
 *     busy (BusyError: limit running and queue full; retry), aborted.
 *
 * applyLimits(result, { maxResults, maxTokens, mode?, headingTokens? }): GrepPage
 *   Pure. Shows a prefix of result.files within maxResults files and maxTokens
 *   estimated tokens (characters / 4); the first file that does not fit is
 *   shown with the lines that fit. page.totals === result.totals.
 *   page.truncated is true exactly when a file or a line was left out.
 *
 * GrepFile: repo (folder), path, language (Zoekt's), commit (indexed, hex),
 * matchCount, matchLines (sorted 1-based lines the matches span), lines:
 * matching lines (each once) and context lines (match: false), text without
 * "\n"/"\r\n", cut at 300 code points with LINE_CUT_MARKER (cut: true),
 * decoded on first access. JSON.stringify gives these fields only.
 *
 * Concurrency: ZoektGrep.gate allows `concurrency` (default 4,
 * CODE_SEARCH_GREP_CONCURRENCY) searches at once per ZoektGrep, `queue` (16)
 * waiting; separate from the vector-query slots. Pass `gate` (a GrepGate) to
 * share one limit across processes (the cluster's worker pool does). A slot
 * is freed when Zoekt answered, or CANCEL_DRAIN_MS after the client cancelled
 * a search Zoekt was running (deadline, caller gone, or reply_too_large):
 * search() settles at once either way.
 */

export { ZoektGrep, zoektGrepOptionsFromEnv, folderFromSource, DEFAULT_GREP_TIMEOUT_MS, DEFAULT_GREP_MAX_MATCHES, RANKED_MAX_MATCHES, TIMEOUT_GRACE_MS, CANCEL_DRAIN_MS } from './grep.js';
export type { ZoektGrepOptions, GrepGate } from './grep.js';
export { ZoektClient, DEFAULT_ZOEKT_ADDR, DEFAULT_MAX_REPLY_BYTES } from './client.js';
export { ConcurrencyGate, DEFAULT_GREP_CONCURRENCY, DEFAULT_GREP_QUEUE, abortError } from './gate.js';
export { translateQuery, scopeQuery, searchOptions, NOT_INDEXED_PLACEHOLDER, SKIP_EXPLANATIONS, MAX_CONTEXT_LINES } from './query.js';
export type { GrepQuery, TranslatedQuery } from './query.js';
export { globToRegex, escapeRe2 } from './glob.js';
export type { CompiledGlob } from './glob.js';
export { resolveLanguage, resolveLanguages, suggestLanguages, languageAliasKey } from './languages.js';
export {
  applyLimits, compareFiles, totalsOf, estimateTokens, defaultHeadingTokens, lineTokens, LINE_TEXT_MAX_CHARS, LINE_CUT_MARKER,
} from './result.js';
export type { GrepFile, GrepLine, GrepLimits, GrepPage, GrepResult, GrepShownFile, GrepTotals } from './result.js';
export { GrepError, UnknownLanguageError, InvalidPathGlobError, RepoNotIndexedError, GrepTimeoutError, BusyError } from './errors.js';
export type { GrepErrorCode, LanguageSuggestion, PartialTotals } from './errors.js';
