/**
 * Every way a grep can fail, as one error class with a `code`. A failure is
 * always one of these, never an empty or partial answer presented as complete.
 */

export type GrepErrorCode =
  /** pattern is the empty string. */
  | 'empty_pattern'
  /** An argument is out of range (contextLines, maxResults, maxTokens...). */
  | 'invalid_argument'
  /** Zoekt's regex parser (Go regexp/syntax, RE2) rejected the pattern; message is the parser's. */
  | 'invalid_regex'
  /** A valid regex Zoekt reduces to "every file" ("(?:)", the empty match): its answer has no match position to count. */
  | 'empty_match_regex'
  /** No language value names a language Zoekt knows (UnknownLanguageError). */
  | 'unknown_language'
  /** A path glob cannot be parsed (InvalidPathGlobError). */
  | 'invalid_path_glob'
  /** A repo folder has no index in Zoekt yet (RepoNotIndexedError). */
  | 'repo_not_indexed'
  /** zoekt-webserver cannot be reached. */
  | 'zoekt_unavailable'
  /** The time limit passed (GrepTimeoutError). */
  | 'timeout'
  /** Zoekt answered, but some shards crashed or were still loading: the answer may miss files. */
  | 'index_incomplete'
  /** Zoekt's answer is over the client's receive limit (CODE_SEARCH_GREP_MAX_REPLY_BYTES): refused unread. Only at or below the match cap (ZoektGrep.search). */
  | 'reply_too_large'
  /** Any other error from Zoekt. */
  | 'zoekt_error'
  /** The concurrency limit and the queue are full (BusyError). */
  | 'busy'
  /** The caller cancelled (its AbortSignal fired). */
  | 'aborted';

export class GrepError extends Error {
  constructor(readonly code: GrepErrorCode, message: string) {
    super(message);
    this.name = 'GrepError';
  }
}

export interface LanguageSuggestion {
  /** The value as given. */
  value: string;
  /** Up to 5 close language names, best first. */
  suggestions: string[];
}

/** Thrown when no language value is known; each value comes with close names. */
export class UnknownLanguageError extends GrepError {
  constructor(readonly unknown: LanguageSuggestion[]) {
    super('unknown_language', `Unknown language${unknown.length > 1 ? 's' : ''}: ${unknown.map((u) =>
      `"${u.value}"${u.suggestions.length ? ` (did you mean ${u.suggestions.map((s) => `"${s}"`).join(', ')}?)` : ''}`).join('; ')}`);
    this.name = 'UnknownLanguageError';
  }
}

export class InvalidPathGlobError extends GrepError {
  constructor(readonly glob: string, reason: string) {
    super('invalid_path_glob', `Invalid path glob ${JSON.stringify(glob)}: ${reason}`);
    this.name = 'InvalidPathGlobError';
  }
}

export class RepoNotIndexedError extends GrepError {
  constructor(readonly repos: string[]) {
    super('repo_not_indexed', `Not in the grep index yet: ${repos.join(', ')}`);
    this.name = 'RepoNotIndexedError';
  }
}

export interface PartialTotals {
  /** Lower bounds: what Zoekt had found when the time ran out. */
  matches: number;
  files: number;
  repos: number;
}

/**
 * The time limit passed. When Zoekt stopped at its own wall-time limit it
 * still answered, and `partialTotals` holds what it had found (lower bounds,
 * never the full totals); when the client deadline passed first it is null.
 */
export class GrepTimeoutError extends GrepError {
  constructor(readonly timeoutMs: number, readonly partialTotals: PartialTotals | null) {
    super('timeout', `Search stopped at the ${timeoutMs} ms time limit${partialTotals
      ? `; partial counts when it stopped (more may exist): at least ${partialTotals.matches} matches in ${partialTotals.files} files across ${partialTotals.repos} repos`
      : ''}. Narrow the search (repos, paths, languages) or a more specific pattern.`);
    this.name = 'GrepTimeoutError';
  }
}

export class BusyError extends GrepError {
  constructor(readonly limit: number, readonly queue: number) {
    super('busy', `Busy: ${limit} greps are running and ${queue} are waiting. Retry shortly.`);
    this.name = 'BusyError';
  }
}
