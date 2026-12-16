/**
 * grep_code arguments to a structured Zoekt query (zoekt.webserver.v1.Q),
 * sent over gRPC, never as a query string (the string parser rewrites
 * regexes).
 *
 *   content   literal: Substring{pattern, content} (the text exactly, never a
 *             regex); regex: Regexp{regexp, content}, parsed by Zoekt with RE2
 *             syntax (Go regexp/syntax, flags ClassNL|PerlX|UnicodeGroups):
 *             ^ and $ match at line breaks, "." does not match "\n", a
 *             negated class and \s do
 *   case      caseSensitive (default false) applies to the content and to the
 *             path globs
 *   languages any of them (Language atoms, names Zoekt stores)
 *   paths     any of them (file-name Regexp atoms, see glob.ts)
 *   repos     RepoSet of the Zoekt repo names of the given folders
 *   always    Branch HEAD, and NOT a skipped-file placeholder
 */

import { GrepError, UnknownLanguageError } from './errors.js';
import type { LanguageSuggestion } from './errors.js';
import { escapeRe2, globToRegex } from './glob.js';
import { resolveLanguages } from './languages.js';
import type { ZoektQ, ZoektSearchOptions } from './proto.js';

export const MAX_CONTEXT_LINES = 5;

export interface GrepQuery {
  /** Text to find; a regex when `regex` is true. Never trimmed; "" is an error. */
  pattern: string;
  /** RE2 syntax (default false: literal text). */
  regex?: boolean;
  /** Default false. */
  caseSensitive?: boolean;
  /** Repo folder names, already resolved and exact; absent or empty means every indexed repo. */
  repos?: readonly string[];
  /** Globs relative to the repo root (glob.ts); any of them. */
  paths?: readonly string[];
  /** Language names or aliases, case-insensitive (languages.ts); any of them. */
  languages?: readonly string[];
  /** Lines of context around each match, 0 to 5 (default 0). */
  contextLines?: number;
}

/**
 * Zoekt stores every file it skipped at index time (binary, over the size
 * limit, 1-2 bytes, too many trigrams, blob missing) as a document whose whole
 * content is "NOT-INDEXED: <reason>" (index/shard_builder.go, notIndexedMarker
 * + SkipReason.explanation() in index/document.go). Every query ANDs NOT this
 * regex: \A and \z make it match only a document that is exactly a
 * placeholder, so a real file that merely contains the text still matches.
 * Zoekt applies it before counting, so totals never include placeholders.
 */
export const SKIP_EXPLANATIONS = [
  'exceeds the maximum size limit',
  'contains too few trigrams',
  'contains binary content',
  'contains too many trigrams',
  'object missing from repository',
  'unknown skip reason',
] as const;
export const NOT_INDEXED_PLACEHOLDER = `\\ANOT-INDEXED: (?:${SKIP_EXPLANATIONS.map(escapeRe2).join('|')})\\z`;

const anyOf = (qs: ZoektQ[]): ZoektQ => (qs.length === 1 ? qs[0] : { or: qs });

export interface TranslatedQuery {
  /** Content atom AND language, path, branch and placeholder filters: everything but the repo scope. */
  query: ZoektQ;
  /** Language names searched (what Zoekt stores). */
  languages: string[];
  /** Language values that name no language: ignored (an unknown language matches no file, and the values are ORed). */
  unknownLanguages: LanguageSuggestion[];
  contextLines: number;
}

/** Translates everything but the repo scope; throws GrepError on bad input. */
export function translateQuery(input: GrepQuery): TranslatedQuery {
  if (typeof input.pattern !== 'string') throw new GrepError('invalid_argument', 'pattern must be a string');
  if (input.pattern === '') throw new GrepError('empty_pattern', 'pattern is empty');
  for (const key of ['repos', 'paths', 'languages'] as const) {
    const v = input[key];
    if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) {
      throw new GrepError('invalid_argument', `${key} must be an array of strings`);
    }
  }
  const contextLines = input.contextLines ?? 0;
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_CONTEXT_LINES) {
    throw new GrepError('invalid_argument', `contextLines must be an integer from 0 to ${MAX_CONTEXT_LINES}`);
  }
  const cs = input.caseSensitive === true;
  const atoms: ZoektQ[] = [
    input.regex === true
      ? { regexp: { regexp: input.pattern, caseSensitive: cs, content: true } }
      : { substring: { pattern: input.pattern, caseSensitive: cs, content: true } },
  ];

  const { names, unknown } = resolveLanguages(input.languages ?? []);
  if (unknown.length && !names.length) throw new UnknownLanguageError(unknown);
  if (names.length) atoms.push(anyOf(names.map((language) => ({ language }))));

  const globs = [...new Set(input.paths ?? [])].map(globToRegex);
  if (globs.length && !globs.some((g) => g.all)) {
    const regexes = [...new Set(globs.map((g) => g.regex))];
    atoms.push(anyOf(regexes.map((regexp) => ({ regexp: { regexp, caseSensitive: cs, fileName: true } }))));
  }

  atoms.push({ branch: { pattern: 'HEAD', exact: true } });
  atoms.push({ not: { regexp: { regexp: NOT_INDEXED_PLACEHOLDER, caseSensitive: true, content: true } } });
  return { query: { and: atoms }, languages: names, unknownLanguages: unknown, contextLines };
}

/** The translated query limited to these Zoekt repo names (null: every repo). */
export function scopeQuery(t: TranslatedQuery, zoektRepoNames: readonly string[] | null): ZoektQ {
  if (zoektRepoNames === null) return t.query;
  const and = (t.query as { and: readonly ZoektQ[] }).and;
  return { and: [...and, { repoSet: [...zoektRepoNames].sort() }] };
}

/**
 * Search options that count every match up to `maxMatches` and bound Zoekt's
 * work above it, without ever cutting a total at or below it:
 *   - TotalMaxMatchCount = maxMatches: the sharded search stops handing out
 *     shards once the matches found are > maxMatches (search/shards.go,
 *     streamSearch); the shards already handed out finish.
 *   - ShardMaxMatchCount = maxMatches + 1: a shard stops before its next
 *     document once it has found >= maxMatches + 1 (index/eval.go), so it
 *     stops only when the total is already over maxMatches. (0 would become
 *     Zoekt's default of 100,000 per shard, SearchOptions.SetDefaults.)
 * So the matches found are > maxMatches exactly when the true total is, and
 * otherwise every file was searched. The per-repo cap stays off.
 *   - MaxDocDisplayCount = maxFiles (0: every file): Zoekt returns only its
 *     first maxFiles files by its own score, cut after the search
 *     (search/aggregate.go); Stats.MatchCount and FileCount still count every
 *     file found, and the stop rule above does not depend on it.
 * MaxMatchDisplayCount stays off: it cuts a file's matches, so its count
 * (index/limit.go); only a call read for its Stats alone sets it (ZoektGrep.search).
 * MaxWallTime is the time left of the call's budget.
 * Scoring stays Zoekt's default formula (UseBM25Scoring off, Zoekt's own
 * default and that of its web UI): each file's score orders the files
 * (compareFiles). BM25 is marked experimental and, when on, ignores every
 * other signal (symbol definitions, file-name matches, repo rank).
 */
export function searchOptions(contextLines: number, maxWallTimeMs: number, maxMatches: number, maxFiles = 0): ZoektSearchOptions {
  return {
    shardMaxMatchCount: maxMatches + 1,
    totalMaxMatchCount: maxMatches,
    shardRepoMaxMatchCount: 0,
    maxDocDisplayCount: maxFiles,
    maxMatchDisplayCount: 0,
    numContextLines: contextLines,
    chunkMatches: true,
    maxWallTimeMs,
  };
}
