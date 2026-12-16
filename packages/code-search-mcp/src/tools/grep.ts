/**
 * grep_code — exact literal and regex search over the indexed repos, on
 * zoekt-webserver (src/zoekt). Listed and served with the file tools
 * (CODE_SEARCH_FILE_TOOLS=1); answers a clear error while
 * CODE_SEARCH_ZOEKT_INDEX_DIR is unset.
 *
 * Repo names resolve like the file tools' (files.ts, the folders under the
 * clone root), except that a bare name held by two orgs searches both, and
 * that unknown names beside known ones, and named clones with no files
 * checked out, are notes in the answer rather than errors. The
 * answer is Markdown: totals first, then the files in the fixed order (Zoekt's
 * score, repo, path) within maxResults files and maxTokens tokens (characters
 * / 4, the whole output counted), with a truncated flag. Totals are exact up
 * to CODE_SEARCH_GREP_MAX_MATCHES; above it Zoekt stops counting, so the
 * header only says "more than <cap> matches" (the same for every call, mode
 * and limit) and the files are a labelled sample that can vary between calls.
 */

import cluster from 'node:cluster';
import { getGraphStore, getRetriever } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { permalink, repoIdentity, type RepoIdentity } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { metrics } from '../observability/metrics.js';
import { WorkerGrepGate } from '../grep-pool.js';
import { REF_LIMITS, RefError, type RefLease } from '../ref-cache.js';
import {
  GrepError, RANKED_MAX_MATCHES, UnknownLanguageError, ZoektGrep, applyLimits, compareFiles, estimateTokens, lineTokens, totalsOf, zoektGrepOptionsFromEnv,
  type GrepFile, type GrepLine, type GrepPage, type GrepResult, type GrepTotals,
} from '../zoekt/index.js';
import { REF_DESCRIPTION, fileToolsEnabled, foldersOutsideRoot, noCheckout, noCheckoutText, noSources, refErrorText, refNote, refStore, resolveRepoFolders, sourcesRoot } from './files.js';
import { indexedCommits } from './indexed-commit.js';
import { PATHS_DESCRIPTION, listProp, nameList, repoList } from './search-filters.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** The tool's description, with this server's match cap (CODE_SEARCH_GREP_MAX_MATCHES). */
const describeGrep = (cap: number): string => `Exact search for a literal text or an RE2 regex in every line of the indexed repos (default branch, or the ref given). Returns the total matches, files and repos, then the files in Zoekt's relevance order (its score for the query), each with its matching lines and their numbers; lines over 300 characters are cut. Totals are exact up to the match cap (${n(cap)} matches). Above it counting stops: the answer says "more than ${n(cap)} matches" without totals, and the files listed are only a sample of matching files that can differ between calls (their lines are true matches); narrow the search with repos, paths or languages for exact totals.${cap > RANKED_MAX_MATCHES ? ` Below the cap but above ${n(RANKED_MAX_MATCHES)} matches, the files listed are the first by repo name, then path, not the most relevant files.` : ''} Files the index skips (binary, over 2 MB, minified with too many trigrams) are not searched. Case-insensitive by default (a few non-ASCII letters, such as Turkish İ and long ſ, fold differently from Unicode lower-casing).`;

const GREP_TOOL = {
  name: 'grep_code',
  inputSchema: {
    type: 'object' as const,
    properties: {
      pattern: { type: 'string', description: 'Text to find, exactly as given, spaces included; an RE2 regex when regex is true. Must not be empty.' },
      regex: { type: 'boolean', description: 'Read pattern as an RE2 regex (default false): ^ and $ match at line ends, "." does not match a newline. An invalid regex returns the parser\'s message.' },
      caseSensitive: { type: 'boolean', description: 'Match case exactly (default false); also applies to paths' },
      repos: listProp('one name or a comma-separated list (commas separate names in an array entry too)', 'Only these repos: name, org/name or github.com/org/name; a name held by two orgs searches both'),
      languages: listProp('one name or a comma-separated list (commas separate names in an array entry too)', 'Only files in any of these languages, case-insensitive, by name or alias: Go, go, golang, TypeScript, ts'),
      paths: listProp('one glob', PATHS_DESCRIPTION),
      ref: { type: 'string', minLength: 1, description: `${REF_DESCRIPTION} Needs repos.` },
      mode: { type: 'string', enum: ['lines', 'files'], description: 'lines (default): matching lines per file; files: match counts per file only' },
      contextLines: { type: 'integer', minimum: 0, maximum: 5, description: 'Lines shown before and after each match (default 0)' },
      maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Files shown at most (default 50); the totals cover every file (up to the match cap)' },
      maxTokens: { type: 'integer', minimum: 1000, maximum: 50000, description: 'Size of the whole answer at most, in tokens of 4 characters (default 10,000); the answer is cut there and marked truncated' },
    },
    required: ['pattern'],
  },
};

const SCHEMA = GREP_TOOL.inputSchema as InputSchema;

export function registerGrepTools() {
  return fileToolsEnabled() ? [{ name: GREP_TOOL.name, description: describeGrep(zoektGrepOptionsFromEnv().maxMatches!), inputSchema: GREP_TOOL.inputSchema }] : [];
}

// ---------------------------------------------------------------------------
// Engine: one per process. In a cluster worker its slots come from the
// primary (grep-pool.ts), so CODE_SEARCH_GREP_CONCURRENCY holds for the pool.
// ---------------------------------------------------------------------------

let engine: { key: string; grep: ZoektGrep } | null = null;
let poolGate: WorkerGrepGate | null = null;

function zoekt(): ZoektGrep {
  const opts = zoektGrepOptionsFromEnv();
  const key = JSON.stringify(opts);
  if (engine?.key !== key) {
    engine?.grep.close();
    if (cluster.isWorker) poolGate ??= new WorkerGrepGate();
    engine = { key, grep: new ZoektGrep({ ...opts, ...(cluster.isWorker ? { gate: poolGate! } : {}) }) };
  }
  return engine.grep;
}

/**
 * The ref engine: the second zoekt-webserver, which serves the ref cache's
 * shards. It shares the pool-wide grep limit.
 */
let refEngine: { key: string; gate: unknown; grep: ZoektGrep } | null = null;

function refZoekt(): ZoektGrep {
  const gate = zoekt().gate;
  const opts = { ...zoektGrepOptionsFromEnv(), addr: process.env.CODE_SEARCH_REF_ZOEKT_ADDR || '127.0.0.1:6071' };
  const key = JSON.stringify(opts);
  if (refEngine?.key !== key || refEngine.gate !== gate) {
    refEngine?.grep.close();
    refEngine = { key, gate, grep: new ZoektGrep({ ...opts, gate }) };
  }
  return refEngine.grep;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const n = (v: number): string => v.toLocaleString('en-US');
const count = (k: number, one: string, many = `${one}s`): string => `${n(k)} ${k === 1 ? one : many}`;

/** Characters of the pattern echoed in the answer at most. */
const PATTERN_ECHO_CHARS = 200;
function echo(pattern: string): string {
  const cps = [...pattern];
  if (cps.length <= PATTERN_ECHO_CHARS) return JSON.stringify(pattern);
  return `${JSON.stringify(cps.slice(0, PATTERN_ECHO_CHARS).join(''))}… (${n(cps.length)} characters)`;
}

/** A path with a control character (a newline, say) is shown quoted, so it stays on its heading line. */
const showPath = (f: GrepFile): string => (/[\x00-\x1f\x7f]/.test(f.path) ? JSON.stringify(`${f.repo}/${f.path}`) : `${f.repo}/${f.path}`);
const heading = (f: GrepFile): string => `### ${showPath(f)} (${count(f.matchCount, 'match', 'matches')})`;
const showLine = (l: GrepLine): string => `${l.line}${l.match ? ':' : '-'} ${l.text}`;

interface Shape {
  pattern: string;
  mode: 'lines' | 'files';
  maxResults: number;
  maxTokens: number;
  /** Notes on the named repos (unknown ones, clones with no files checked out), after the header. */
  notes: string[];
  /** The ref notes among `notes`: shown, but outside the maxTokens budget, so a ref answer is the no-ref answer plus its Note. */
  refNotes: Set<string>;
}

/**
 * Why the page is short, for the truncated line: the match cap, the reply
 * limit (very long matching lines) or more than RANKED_MAX_MATCHES matches,
 * the file count or the size. Above the cap
 * the line depends on the cap alone, so the header is the same for every call,
 * mode and limit.
 */
function truncation(result: Pick<GrepResult, 'capped' | 'maxMatches' | 'replyLimited' | 'files'>, page: GrepPage, s: Shape): string {
  if (result.capped) {
    return `truncated: yes, match cap reached: counting stopped at ${n(result.maxMatches)} matches, so the totals are not known. The files below are a sample of matching files, which can differ between calls; their lines are true matches. Narrow the search with repos, paths or languages, or a more specific pattern, for exact totals`;
  }
  const last = page.files[page.files.length - 1];
  if (result.replyLimited) {
    const narrow = 'the search with repos, paths or languages, or a more specific pattern, to list';
    if (result.files.length === 0) return `truncated: yes, no file is shown because the matching lines are very long (minified code, for example): those of the first repos by name, and of the files ranked first in each, are over the reply limit by themselves. Narrow ${narrow} files`;
    const tokens = page.filesOmitted > 0 || (last && last.linesOmitted > 0) ? ` (maxTokens ${n(s.maxTokens)} cut the list further; raise it, up to 50,000)` : '';
    if (result.replyLimited.manyMatches) {
      const why = `the search has more than ${n(RANKED_MAX_MATCHES)} matches, too many to fetch every file in time and put them in relevance order`;
      if (result.replyLimited.fewer) {
        return `truncated: yes, fewer files are shown: ${why}, so the files below are the first by repo name, then path, that fit in the reply limit (of a repo over the limit by itself, those Zoekt ranks first in it when it is one index shard, else none), not the most relevant files; the same call lists the same files${tokens}. Narrow ${narrow} the most relevant files first`;
      }
      return `truncated: yes, the files below are the first by repo name, then path, not the most relevant files: ${why}; the same call lists the same files${tokens}. Raise maxResults (up to 500) for more files, or narrow ${narrow} the most relevant files first`;
    }
    if (result.replyLimited.fewer) {
      return `truncated: yes, fewer files are shown because their matching lines are very long (minified code, for example): all the files together are over the reply limit, so the files below are the first by repo name, then path, that fit (of a repo over the limit by itself, those Zoekt ranks first in it when it is one index shard, else none), not the most relevant files; the same call lists the same files${tokens}. Narrow ${narrow} every file`;
    }
    return `truncated: yes, the files below are the first by repo name, then path, that fit (of a repo over the limit by itself, those Zoekt ranks first in it when it is one index shard, else none), not the most relevant files: the matching lines of all the files together are very long (minified code, for example), over the reply limit, so they cannot be put in relevance order; the same call lists the same files${tokens}. Raise maxResults (up to 500) for more files, or narrow ${narrow} every file`;
  }
  if (!page.truncated) return 'truncated: no';
  const parts: string[] = [];
  if (page.filesOmitted > 0) parts.push(count(page.filesOmitted, 'more file'));
  if (last && last.linesOmitted > 0) parts.push(`${count(last.linesOmitted, 'more line')} of the last file shown`);
  const byCount = page.files.length >= s.maxResults && !(last && last.linesOmitted > 0);
  const limit = byCount ? `maxResults ${n(s.maxResults)}; raise it (up to 500)` : `maxTokens ${n(s.maxTokens)}; raise it (up to 50,000)`;
  return `truncated: yes, ${parts.join(' and ')} not shown (${limit} or narrow the search with repos, paths or languages)`;
}

function headerLines(result: Pick<GrepResult, 'totals' | 'capped' | 'maxMatches' | 'replyLimited' | 'files' | 'unknownLanguages' | 'languages'>, page: GrepPage, s: Shape): string[] {
  const t: GrepTotals = result.totals;
  let found: string;
  if (result.capped) {
    // The counts Zoekt reached above the cap vary between calls: only the cap is stated.
    found = `Found more than ${count(result.maxMatches, 'match', 'matches')} for ${echo(s.pattern)}`;
  } else {
    found = `Found ${count(t.matches, 'match', 'matches')} in ${count(t.files, 'file')} across ${count(t.repos, 'repo')} for ${echo(s.pattern)}`;
    if (t.files > 0) found += ` (showing ${count(page.files.length, 'file')}${s.mode === 'files' ? ', counts only' : ''})`;
  }
  const lines = [found, truncation(result, page, s)];
  if (result.unknownLanguages.length > 0) {
    const shown = result.unknownLanguages.slice(0, 5).map((u) => ({ value: [...u.value].slice(0, 60).join(''), suggestions: u.suggestions }));
    const more = result.unknownLanguages.length - shown.length;
    lines.push(`Note: ${new UnknownLanguageError(shown).message}${more > 0 ? ` (and ${n(more)} more)` : ''}: ignored; searched ${result.languages.join(', ')}.`);
  }
  for (const note of s.notes) lines.push(`Note: ${note}`);
  return lines;
}

/** What is shown beside the files: a permalink per file, and (lines mode) the symbol line before a line. */
interface Extras {
  links: Map<GrepFile, string>;
  /** file -> index in file.lines -> the symbol line shown before that line. */
  symbols: Map<GrepFile, Map<number, string>>;
}

const NO_EXTRAS: Extras = { links: new Map(), symbols: new Map() };

/** The page of files shown, with `extras` counted against maxTokens. */
function pageOf(result: GrepResult, s: Shape, extras: Extras): GrepPage {
  const linesMode = s.mode === 'lines';
  const worst: GrepPage = {
    totals: result.totals,
    files: Array.from({ length: Math.min(result.totals.files, s.maxResults) }, () => ({ file: result.files[0], lines: [], linesOmitted: Number.MAX_SAFE_INTEGER })),
    filesOmitted: Math.max(result.totals.files, 1),
    truncated: true,
  };
  // The header's longest form (largest counts, the longer limit wording) plus a blank line.
  const reserve = estimateTokens(headerLines(result, worst, { ...s, notes: s.notes.filter((x) => !s.refNotes.has(x)), maxResults: Number.MAX_SAFE_INTEGER, maxTokens: Number.MAX_SAFE_INTEGER }).join('\n') + '\n\n') + 8;
  const linkOf = (f: GrepFile): string | undefined => extras.links.get(f);
  const symbolOf = (f: GrepFile, i: number): string | undefined => extras.symbols.get(f)?.get(i);
  return applyLimits(result, {
    maxResults: s.maxResults,
    maxTokens: Math.max(1, s.maxTokens - reserve),
    mode: s.mode,
    headingTokens: (f) => estimateTokens(`${linesMode ? '\n' : ''}${heading(f)}\n${linkOf(f) ? `${linkOf(f)}\n` : ''}`),
    lineTokens: (f, i) => lineTokens(f.lines[i]) + (symbolOf(f, i) ? estimateTokens(`${symbolOf(f, i)}\n`) : 0),
  });
}

/**
 * The answer: header, then the page of files. Every part is counted against
 * maxTokens (characters / 4): the header with room for its largest numbers,
 * each heading and its link with the blank line before it, each line with its
 * symbol line and newline.
 */
function render(result: GrepResult, s: Shape, extras: Extras = NO_EXTRAS): string {
  const linesMode = s.mode === 'lines';
  const linkOf = (f: GrepFile): string | undefined => extras.links.get(f);
  const symbolOf = (f: GrepFile, i: number): string | undefined => extras.symbols.get(f)?.get(i);
  const page = pageOf(result, s, extras);
  const out = headerLines(result, page, s);
  if (page.files.length > 0) {
    if (!linesMode) out.push('');
    for (const shown of page.files) {
      const link = linkOf(shown.file);
      if (linesMode) {
        out.push('', heading(shown.file), ...(link ? [link] : []));
        shown.lines.forEach((l, i) => {
          const sym = symbolOf(shown.file, i);
          if (sym) out.push(sym);
          out.push(showLine(l));
        });
      } else out.push(heading(shown.file), ...(link ? [link] : []));
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Links and the containing symbol
// ---------------------------------------------------------------------------

const NO_INDEX_NOTE = 'the function or class containing each line is not shown: the search index is not available.';
const quoted = (s: string): string => (/[\x00-\x1f\x7f]/.test(s) ? JSON.stringify(s) : s);

interface SymbolRange { startLine: number; endLine: number; entityName: string; parentEntity: string; entityType: string }

/** The symbol line shown before each line of `f` where the symbol changes; none when every line is top level. */
function symbolLines(f: GrepFile, ranges: readonly SymbolRange[], keys: Set<string> | null): Map<number, string> {
  const at = f.lines.map((l) => {
    let best: SymbolRange | undefined;
    for (const r of ranges) {
      if (r.startLine > l.line || r.endLine < l.line) continue;
      const span = r.endLine - r.startLine;
      if (!best || span < best.endLine - best.startLine || (span === best.endLine - best.startLine && r.startLine > best.startLine)) best = r;
    }
    // A whole-file chunk (YAML, Markdown: entity type module, named after the file) is no function or class.
    return best && best.entityName !== '' && best.entityType !== 'module' ? best : undefined;
  });
  const out = new Map<number, string>();
  if (at.every((r) => r === undefined)) return out;
  const label = (r: SymbolRange | undefined): string => {
    if (!r) return '@ top level';
    const display = (r.parentEntity ? `${r.parentEntity}.` : '') + r.entityName.replace(/\$\d+$/, '');
    const id = `${f.repo}::${f.path}::${display}`;
    return `@ ${r.entityType} ${quoted(display)}${keys?.has(id) ? ` · id ${quoted(id)}` : ''}`;
  };
  let prev: string | undefined;
  at.forEach((r, i) => {
    const line = label(r);
    if (i === 0 || line !== prev) out.set(i, line);
    prev = line;
  });
  return out;
}

/**
 * Permalinks for the files shown (every mode) and, in lines mode, the
 * function or class holding each line, from the index. Symbols are shown only
 * for files whose indexed commit is the commit Zoekt read, so the chunk line
 * ranges describe the lines shown. A failure of the index adds a note and no
 * symbols; an index that is not ready adds nothing.
 */
async function extrasFor(result: GrepResult, root: string | null, s: Shape, ctx: ServerContext, signal?: AbortSignal, symbols = true): Promise<Extras> {
  const files = result.files.slice(0, s.maxResults);
  const extras: Extras = { links: new Map(), symbols: new Map() };
  const ids = new Map<string, RepoIdentity | null>();
  if (root) {
    await Promise.all([...new Set(files.map((f) => f.repo))].map(async (repo) => { ids.set(repo, await repoIdentity(root, repo)); }));
  }
  for (const f of files) {
    const id = ids.get(f.repo);
    if (id) extras.links.set(f, permalink(id, f.path, f.matchLines[0], undefined, f.commit || id.commit));
  }
  if (!symbols || s.mode !== 'lines' || !ctx.indexReady || signal?.aborted || files.length === 0) return extras;
  // Symbol lines only add to a file's cost, so the files shown are a prefix of those that fit with links alone: look up those.
  const fits = new Set(pageOf(result, s, extras).files.map((p) => p.file));
  const shown = files.filter((f) => fits.has(f));
  try {
    const config = resolvedKnowledgeConfig();
    const retriever = await getRetriever(ctx.projectName, config);
    const indexed = await indexedCommits(ctx, retriever, shown.map((f) => f.repo));
    const kept = shown.filter((f) => {
      const sha = indexed.get(f.repo);
      return sha != null && sha === (f.commit || ids.get(f.repo)?.commit || '').toLowerCase();
    });
    const ranges = await retriever.vectorStore.fileChunkRanges(kept.map((f) => ({ repoName: f.repo, filePath: f.path })));
    const byFile = new Map<string, SymbolRange[]>();
    for (const r of ranges) {
      const k = `${r.repoName}\u0000${r.filePath}`;
      (byFile.get(k) ?? byFile.set(k, []).get(k)!).push(r);
    }
    // Node keys per repo; without the graph the symbols show without ids.
    const keys = new Map<string, Set<string>>();
    try {
      const graph = await getGraphStore(ctx.projectName, config);
      if (graph) {
        const paths = new Map<string, Set<string>>();
        for (const f of kept) (paths.get(f.repo) ?? paths.set(f.repo, new Set()).get(f.repo)!).add(f.path);
        for (const [repo, p] of paths) keys.set(repo, new Set(graph.nodesInFiles(repo, [...p])));
      }
    } catch { keys.clear(); }
    for (const f of kept) {
      const m = symbolLines(f, byFile.get(`${f.repo}\u0000${f.path}`) ?? [], keys.get(f.repo) ?? null);
      if (m.size > 0) extras.symbols.set(f, m);
    }
  } catch {
    s.notes.push(NO_INDEX_NOTE);
  }
  return extras;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function grepErrorText(e: GrepError): string {
  switch (e.code) {
    case 'invalid_regex': return `grep_code: invalid regex: ${e.message}`;
    case 'empty_pattern': return 'grep_code: "pattern" must not be empty.';
    case 'repo_not_indexed': return `grep_code: ${e.message}. A repo can be searched once the grep index has caught up with its clone; retry later.`;
    case 'zoekt_unavailable': return `grep_code: the grep index server cannot be reached (it may be starting or restarting); retry shortly. ${e.message}`;
    case 'aborted': return 'grep_code: cancelled by the client.';
    default: return `grep_code: ${e.message}`;
  }
}

/** The file as shown under its clone folder: the ref engine names its repos `<folder>@<sha>`. */
const asFolder = (f: GrepFile, folder: string): GrepFile => ({
  repo: folder, path: f.path, language: f.language, commit: f.commit, matchCount: f.matchCount, matchLines: f.matchLines, score: f.score,
  get lines() { return f.lines; },
});

/** A ref-engine answer with its repos named by clone folder, in the fixed order. */
function byFolder(result: GrepResult, folderOf: ReadonlyMap<string, string>): GrepResult {
  const folder = (r: string) => folderOf.get(r) ?? r;
  return {
    ...result,
    files: result.files.map((f) => asFolder(f, folder(f.repo))).sort(compareFiles),
    ...(result.replyLimited ? { replyLimited: { ...result.replyLimited, repos: result.replyLimited.repos.map(folder) } } : {}),
  };
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/** ZoektGrep re-reads its repo list at most once a second: a shard indexed a moment ago may need one more try. */
const REF_RETRY_MS = 1_100;

/**
 * With CODE_SEARCH_FRESH_CLONES=1, an answer holding files of one repo at two
 * commits (Zoekt replaces a multi-shard repo's shards one by one) is searched
 * again; mutable for tests.
 */
export const FRESH_READ_LIMITS = { versionRetryMs: 300, versionRetries: 2 };

/** A repo still mixed after the retries. */
class UpdatingError extends Error {
  constructor(readonly folder: string) { super(`${folder} was being updated during the search`); }
}

/** The first repo among `files` whose files were indexed at more than one commit, else null. */
function mixedVersions(files: readonly GrepFile[]): string | null {
  const seen = new Map<string, string>();
  for (const f of files) {
    if (!f.commit) continue;
    const first = seen.get(f.repo);
    if (first === undefined) seen.set(f.repo, f.commit);
    else if (first !== f.commit) return f.repo;
  }
  return null;
}

async function grep(args: Record<string, unknown>, ctx: ServerContext, signal?: AbortSignal): Promise<ToolResult> {
  if (!process.env.CODE_SEARCH_ZOEKT_INDEX_DIR) {
    return toolError('grep_code: not available on this server: no grep index is configured (CODE_SEARCH_ZOEKT_INDEX_DIR is not set). Use search_exact for keyword search.');
  }
  const ref = args.ref === undefined || args.ref === null ? undefined : (args.ref as string);
  if (ref !== undefined && (args.repos === undefined || args.repos === null)) {
    return toolError('grep_code: "ref" needs "repos": a branch, tag or commit is looked up per repo.');
  }
  let folders: string[] | undefined;
  const root = sourcesRoot(ctx);
  const notes: string[] = [];
  /** Named clones with commits but no files checked out (read_file's test). */
  let empty: string[] = [];
  let unknown: string | null = null;
  if (args.repos !== undefined && args.repos !== null) {
    const names = nameList(args.repos);
    if (names.length === 0) return toolError('grep_code: "repos" must name at least one repo.');
    if (!root) return noSources('grep_code');
    const resolved = await resolveRepoFolders(root, names);
    if ('error' in resolved) return toolError(`grep_code: ${resolved.error}`);
    folders = resolved.folders;
    // Unknown names among known ones: the known ones are searched.
    unknown = resolved.unknown;
    if (unknown) notes.push(`${unknown} Not searched; the answer covers the other named repos.`);
    if (ref !== undefined && folders.length > REF_LIMITS.maxRepos) {
      return toolError(`grep_code: "ref" can be given with at most ${REF_LIMITS.maxRepos} repos (${folders.length} named).`);
    }
    const checked = await Promise.all(folders.map((f) => noCheckout(root, f)));
    empty = folders.filter((_, i) => checked[i]).sort();
  }
  const languages = args.languages === undefined || args.languages === null ? undefined : nameList(args.languages);
  if (languages?.length === 0) return toolError('grep_code: "languages" must name at least one language.');
  const paths = args.paths === undefined || args.paths === null ? undefined : Array.isArray(args.paths) ? (args.paths as string[]) : [args.paths as string];
  const shape: Shape = {
    pattern: args.pattern as string,
    mode: (args.mode as 'lines' | 'files' | undefined) ?? 'lines',
    maxResults: (args.maxResults as number | undefined) ?? 50,
    maxTokens: (args.maxTokens as number | undefined) ?? 10_000,
    notes,
    refNotes: new Set(),
  };
  const leases: RefLease[] = [];
  try {
    // With a ref: a lease per folder first (a slow fetch holds no search slot), then the engine.
    let onRefs = false;
    /** Ref-engine repo name -> clone folder. */
    const folderOf = new Map<string, string>();
    /** Clone folder -> ref-engine repo name. */
    const zoektOf = new Map<string, string>();
    if (ref !== undefined && root && folders) {
      const settled = await Promise.allSettled(folders.map(async (folder) => {
        const lease = await refStore().acquire({ root, folder, ref, index: true }, signal);
        leases.push(lease);
        return lease;
      }));
      const missing: string[] = [];
      const found: Array<{ folder: string; lease: RefLease }> = [];
      for (const [i, r] of settled.entries()) {
        if (r.status === 'fulfilled') found.push({ folder: folders[i], lease: r.value });
        else if (r.reason instanceof RefError && r.reason.code === 'unknown_ref') missing.push(`${folders[i]} has no branch, tag or commit "${ref}" (GitHub): not searched.`);
        else throw r.reason;
      }
      if (found.length === 0) return toolError(`grep_code: ${missing.join(' ')}`);
      let targets = found;
      if (found.some((t) => t.lease.target.kind === 'tree')) {
        // One engine per call: the folders at their default branch are searched as checkouts at the clone's HEAD too.
        onRefs = true;
        // allSettled: every acquire finishes (and is in `leases`) before an error leaves, so the finally releases them all.
        const second = await Promise.allSettled(found.map(async (t) => {
          const target = t.lease.target;
          if (target.kind === 'tree' || target.commit === '') return t;
          const lease = await refStore().acquire({ root, folder: t.folder, ref: target.commit, index: true, tree: true }, signal);
          leases.push(lease);
          return { folder: t.folder, lease, was: t.lease };
        }));
        const failed = second.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failed) throw failed.reason;
        targets = second.map((r) => (r as PromiseFulfilledResult<(typeof found)[number]>).value);
        targets = targets.filter((t) => t.lease.target.kind === 'tree');
      }
      // headerLines writes the "Note: " prefix.
      for (const t of found) {
        const note = refNote(ref, t.lease.target).slice('Note: '.length);
        notes.push(note);
        shape.refNotes.add(note);
      }
      for (const m of missing) notes.push(m);
      folders = found.map((t) => t.folder);
      if (onRefs) {
        for (const t of targets) {
          const target = t.lease.target;
          if (target.kind !== 'tree') continue;
          folderOf.set(target.zoektFolder, t.folder);
          zoektOf.set(t.folder, target.zoektFolder);
        }
        // Clones with no commit have nothing to search.
        folders = targets.map((t) => t.folder);
      }
    }
    // The clones with no files checked out are searched at a ref (a checkout of it); only the default-branch path reports them.
    if (!onRefs) {
      empty = empty.filter((f) => folders?.includes(f));
      for (const f of empty) notes.push(noCheckoutText(f, 'searched'));
    } else empty = [];

    const engine = onRefs ? refZoekt() : zoekt();
    const search = async (repos: readonly string[] | undefined): Promise<GrepResult> => {
      const query = {
        pattern: shape.pattern,
        regex: args.regex === true,
        caseSensitive: args.caseSensitive === true,
        ...(repos ? { repos: onRefs ? repos.map((f) => zoektOf.get(f) ?? f) : repos } : {}),
        ...(languages ? { languages } : {}),
        ...(paths ? { paths } : {}),
        // Files mode shows no line: Zoekt sends none around the matches.
        contextLines: shape.mode === 'files' ? 0 : (args.contextLines as number | undefined) ?? 0,
      };
      const run = () => engine.search(query, { signal, maxFiles: shape.maxResults });
      const once = async (): Promise<GrepResult> => {
        let r: GrepResult;
        try {
          r = await run();
        } catch (e) {
          if (!onRefs || !(e instanceof GrepError) || e.code !== 'repo_not_indexed') throw e;
          await sleep(REF_RETRY_MS, signal);
          r = await run();
        }
        return onRefs ? byFolder(r, folderOf) : r;
      };
      let answer = await once();
      // A checkout at a ref never changes: only the default-branch engine can be caught mid-update.
      if (onRefs || process.env.CODE_SEARCH_FRESH_CLONES !== '1') return answer;
      for (let tries = 0; ; tries++) {
        const mixed = mixedVersions(answer.files);
        if (mixed === null) return answer;
        if (tries >= FRESH_READ_LIMITS.versionRetries) throw new UpdatingError(mixed);
        metrics.queriesTotal.inc({ mode: 'grep', outcome: 'version_retry' });
        await sleep(FRESH_READ_LIMITS.versionRetryMs, signal);
        answer = await once();
      }
    };
    let result = await search(folders);
    // A folder the index holds that resolves outside the clone root (a
    // symlink), or no longer exists, is not shown, as read_file and
    // list_tree refuse it.
    const outside = root ? await foldersOutsideRoot(root, result.replyLimited?.repos ?? result.files.map((f) => f.repo)) : new Set<string>();
    if (outside.size > 0 && result.replyLimited) {
      // The totals count files of theirs that are not here: search the other repos again.
      const inside = result.replyLimited.repos.filter((f) => !outside.has(f));
      result = inside.length > 0 ? await search(inside) : { ...result, files: [], totals: totalsOf([]), replyLimited: undefined };
    } else if (outside.size > 0) {
      const files = result.files.filter((f) => !outside.has(f.repo));
      result = { ...result, files, totals: result.capped ? result.totals : totalsOf(files) };
    }
    // Every repo searched is a clone with no files checked out, and nothing matched: say only that.
    if (folders && empty.length === folders.length && !result.capped && result.totals.matches === 0) {
      return toolError(`grep_code: ${[...(unknown ? [unknown] : []), ...empty.map((f) => noCheckoutText(f, 'searched'))].join(' ')}`);
    }
    // No symbols at a ref: the semantic index holds the default branch only.
    const extras = await extrasFor(result, root, shape, ctx, signal, !onRefs);
    return toolText(render(result, shape, extras));
  } catch (e) {
    if (e instanceof RefError) return toolError(refErrorText('grep_code', e));
    if (e instanceof GrepError) return toolError(grepErrorText(e));
    if (e instanceof UpdatingError) return toolError(`grep_code: ${e.folder} was being updated during the search; retry in a few seconds.`);
    throw e;
  } finally {
    for (const l of leases) l.release();
  }
}

export async function handleGrepTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (name !== GREP_TOOL.name || !fileToolsEnabled()) return null;
  const invalid = validateArgs(SCHEMA, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  const started = Date.now();
  let result: ToolResult;
  try {
    result = await grep(args, ctx, signal);
  } catch (err) {
    result = toolError(`grep_code failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
