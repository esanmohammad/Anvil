/**
 * get_line_history: which commits changed some lines of a file, newest first,
 * with the change each made to them: `git log --first-parent -L a,b:path`,
 * from GitHub (the clones are shallow).
 *
 * The first-parent chain comes from the commit list (with parents) and the
 * file's git object id at each chain commit from GraphQL, so a commit changed
 * the file exactly when the id differs from its first parent's: merges count
 * by their first parent, as git's --first-parent does, and a branch's own
 * commits never do. For each such commit the change is computed here from the
 * two file versions (fetched once each, by object id) with myers.ts, git's own
 * diff, so every change sits where `git log -L` puts it (GitHub's patches use
 * the indent heuristic, which moves some). GitHub's file list of the commit is
 * read only where the file appeared, to tell an addition from a rename.
 * line-tracker.ts maps each range to the parent's version.
 */

import { posix } from 'node:path';
import type { ServerContext } from '../server.js';
import { repoIdentity } from '../repo-identity.js';
import { Counter, metrics, registry } from '../observability/metrics.js';
import { BlobTooLargeError, GitHubError, validRef, type CommitNode, type GitHubClient } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import { diffLines, splitLines, type Change } from '../history/myers.js';
import { excerpt, trackStep, type ExcerptLine, type LineText, type Span } from '../history/line-tracker.js';
import { errorText } from './commits.js';
import { cloneFileLines, fileToolsEnabled, n, noSources, repoProp, resolveRepo, sourcesRoot } from './files.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Per-call bounds. Mutable only so tests can reach them with small inputs. */
export const HISTORY_LIMITS = {
  /** Commits that changed the file looked at per call, all ranges together. */
  scanMax: 200,
  /** Pages of 100 commits read per call to follow the first-parent chain. */
  pagesMax: 30,
  /** Approximate tokens (characters / 4) of one answer. */
  maxTokens: 12_000,
  /** Diff lines shown per commit. */
  excerptLines: 120,
  /** Characters of one diff line shown; the rest is counted. */
  maxRowChars: 400,
  /** A file version larger than this (bytes) is not read or diffed here: history stops. */
  maxFileBytes: 8 * 1024 * 1024,
  /** Wall-clock budget of one call; past it the answer stops with how to continue. */
  timeoutMs: 60_000,
};

const MAX_RANGES = 10;
const MAX_RANGE_LINES = 2000;

const lineProp = (what: string) => ({ type: 'integer', minimum: 1, description: what });

const HISTORY_TOOLS = [
  {
    name: 'get_line_history',
    description: 'Which commits changed some lines of a file, newest first, with the exact change each made to those lines: like `git log --first-parent -L <startLine>,<endLine>:<path>`, from GitHub (live). The lines are followed through edits above and below them, merges (by their first parent) and renames, back to the commit that added them. Give startLine and endLine, or ranges (1-10 of them, each at most 2,000 lines). Starts at the commit read_file serves (the indexed commit), so the line numbers are the ones read_file shows; or at ref (branch, tag or commit). Per range: up to maxCommits commits (default 10). Each commit: SHA (12 characters), commit date (UTC), author, first line of the message, where the lines were in it and in its parent, and a diff of the change to them. A cut answer ends a range with "More: call again with ref=..., path=..., startLine=..., endLine=..." to get the older commits.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        path: { type: 'string', minLength: 1, description: 'File path relative to the repo root' },
        startLine: lineProp('First line, from 1 (with endLine)'),
        endLine: lineProp('Last line, inclusive (with startLine)'),
        ranges: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_RANGES,
          items: { type: 'object', properties: { startLine: lineProp('First line, from 1'), endLine: lineProp('Last line, inclusive') }, required: ['startLine', 'endLine'] },
          description: 'Several line ranges of the file (instead of startLine and endLine); they share the work of one call',
        },
        ref: { type: 'string', minLength: 1, description: 'Branch, tag or commit (full or at least 7 characters) to start from (default: the commit read_file serves)' },
        maxCommits: { type: 'integer', minimum: 1, maximum: 50, description: 'Commits to return per range (default 10)' },
      },
      required: ['repo', 'path'],
    },
  },
];

export function registerLineHistoryTools() {
  return fileToolsEnabled() ? HISTORY_TOOLS : [];
}

const SCHEMA = HISTORY_TOOLS[0].inputSchema as InputSchema;
const TOOL = 'get_line_history';

const historyMetrics = {
  calls: registry.register(new Counter('code_search_line_history_calls_total', 'get_line_history calls by outcome (ok, cut: stopped early with how to continue, error).')),
  commits: registry.register(new Counter('code_search_line_history_commits_examined_total', 'Commits that changed the file, examined by get_line_history.')),
  versions: registry.register(new Counter('code_search_line_history_file_versions_total', 'File versions get_line_history downloaded to diff (cache misses included, hits not told apart).')),
};

// ---------------------------------------------------------------------------
// Walking the first-parent chain
// ---------------------------------------------------------------------------

interface Result {
  node: CommitNode;
  /** The range in this commit's version and in its parent's (null: added here). */
  here: Span;
  before: Span | null;
  parent: string | null;
  path: string;
  pathBefore: string;
  lines: ExcerptLine[];
}

type End =
  | { kind: 'origin'; node: CommitNode }
  | { kind: 'more'; ref: string; path: string; span: Span }
  | { kind: 'stop'; text: string };

interface Track { asked: Span; span: Span; results: Result[]; end?: End }

/** The walk had to stop before the ranges were done: why, in words. */
class Stop extends Error {}
/** A file version the walk cannot diff: binary, or too large. */
class Unreadable extends Error {}

interface Walk {
  client: GitHubClient;
  org: string;
  repo: string;
  start: string;
  path: string;
  tracks: Track[];
  maxCommits: number;
  deadline: number;
  signal?: AbortSignal;
}

const short = (sha: string): string => sha.slice(0, 12);

/**
 * Follow the first-parent chain from `w.start` until every range is done or a
 * limit is reached. Returns why it stopped early (null: it did not); a range
 * still open then ends with a continuation from where the walk stood.
 */
async function walk(w: Walk): Promise<string | null> {
  const { client, org, repo } = w;
  const nodes = new Map<string, CommitNode>();
  let pagesRead = 0;
  let hasNext = true;
  const need = async (sha: string): Promise<CommitNode> => {
    while (!nodes.has(sha)) {
      if (!hasNext) throw new Error(`commit ${short(sha)} is not in the history GitHub lists from ${short(w.start)}`);
      if (pagesRead >= HISTORY_LIMITS.pagesMax) throw new Stop(`followed ${n(HISTORY_LIMITS.pagesMax * 100)} commits of history (the limit of one call)`);
      const count = Math.min(pagesRead === 0 ? 1 : 3, HISTORY_LIMITS.pagesMax - pagesRead);
      const got = await Promise.all(Array.from({ length: count }, (_, i) => client.listCommitNodes(org, repo, { sha: w.start, perPage: 100, page: pagesRead + i + 1 }, w.signal)));
      pagesRead += count;
      for (const r of got) for (const row of r.rows) nodes.set(row.sha.toLowerCase(), row);
      hasNext = got.every((r) => r.hasNext);
    }
    return nodes.get(sha)!;
  };

  let path = w.path;
  let ids = new Map<string, string | null>();
  const idOf = async (sha: string): Promise<string | null> => {
    if (!ids.has(sha)) {
      // The commit and the chain below it as far as already listed, in one query.
      const ahead = [sha];
      for (let x = sha; ahead.length < 100;) {
        const p = nodes.get(x)?.parents[0];
        if (!p || !nodes.has(p) || ids.has(p)) break;
        ahead.push(p);
        x = p;
      }
      for (const [k, v] of await client.fileIds(org, repo, path, ahead, w.signal)) ids.set(k, v);
    }
    return ids.get(sha) ?? null;
  };

  const active = (): Track[] => w.tracks.filter((t) => !t.end);
  let pos = w.start;
  let examined = 0;
  let done = 0;
  try {
    while (active().length > 0) {
      if (Date.now() > w.deadline) throw new Stop(`reached the ${HISTORY_LIMITS.timeoutMs / 1000} s limit of one call`);
      const node = await need(pos);
      const parent = node.parents[0] as string | undefined;
      if (parent !== undefined) await need(parent);
      const idHere = await idOf(pos);
      if (idHere === null) throw new Error(`${path} is missing at ${short(pos)}`);
      const idParent = parent === undefined ? null : await idOf(parent);
      if (parent !== undefined && idHere === idParent) { pos = parent; continue; }
      if (examined >= HISTORY_LIMITS.scanMax) throw new Stop(`looked at ${n(HISTORY_LIMITS.scanMax)} commits that changed the file (the limit of one call)`);
      examined++;
      historyMetrics.commits.inc();

      const change = await changeOf(w, node, parent, path, idHere, idParent);
      for (const t of active()) {
        if (change.kind === 'unreadable') { t.end = { kind: 'stop', text: change.text }; continue; }
        const changes = change.kind === 'added' ? [{ i1: 0, chg1: 0, i2: 0, chg2: t.span.end }] : change.changes;
        const step = trackStep(t.span, changes);
        if (step.touched.length === 0) { t.span = step.parent!; continue; }
        t.results.push({
          node, here: t.span, before: step.parent, parent: parent ?? null, path, pathBefore: change.kind === 'diff' ? change.oldPath : path,
          lines: excerpt(t.span, step.touched, changes, change.text),
        });
        if (step.parent === null) { t.end = { kind: 'origin', node }; continue; }
        t.span = step.parent;
        if (t.results.length >= w.maxCommits) t.end = { kind: 'more', ref: parent!, path: change.kind === 'diff' ? change.oldPath : path, span: step.parent };
      }
      done++;
      if (change.kind === 'diff' && change.oldPath !== path) { path = change.oldPath; ids = new Map(); }
      if (parent === undefined) break;
      pos = parent;
    }
    return null;
  } catch (err) {
    let why: string;
    if (err instanceof Stop) why = err.message;
    else if (err instanceof GitHubError && done > 0) why = accessText(err).replace(`${TOOL}: `, '').replace(/\.$/, '');
    else throw err;
    for (const t of active()) t.end = { kind: 'more', ref: pos, path, span: t.span };
    return why;
  }
}

type ChangeOf =
  | { kind: 'added'; text: LineText }
  | { kind: 'diff'; changes: Change[]; text: LineText; oldPath: string }
  | { kind: 'unreadable'; text: string };

/** A file version as lines; Unreadable when binary (a NUL byte) or over maxFileBytes. */
async function version(w: Walk, id: string, where: string): Promise<string[]> {
  historyMetrics.versions.inc();
  let text: string;
  try {
    text = await w.client.blob(w.org, w.repo, id, w.signal, HISTORY_LIMITS.maxFileBytes);
  } catch (err) {
    if (err instanceof BlobTooLargeError) throw new Unreadable(`The file is over ${n(HISTORY_LIMITS.maxFileBytes)} bytes ${where}; history stops here.`);
    throw err;
  }
  if (text.includes('\0')) throw new Unreadable(`Binary file ${where}; history stops here.`);
  return splitLines(text);
}

/** What commit `node` did to the file, compared with its first parent (ids: the file's object id in each). */
async function changeOf(w: Walk, node: CommitNode, parent: string | undefined, path: string, idHere: string, idParent: string | null): Promise<ChangeOf> {
  const sha = node.sha.toLowerCase();
  try {
    let oldPath = path;
    let idOld = idParent;
    if (parent !== undefined && idParent === null) {
      // The file appeared here: renamed, or added (also when GitHub's list of the commit's files was cut before it).
      const { entry } = await w.client.commitFile(w.org, w.repo, sha, path, w.signal);
      if (entry?.status === 'renamed' && entry.previousFilename) {
        idOld = (await w.client.fileIds(w.org, w.repo, entry.previousFilename, [parent], w.signal)).get(parent) ?? null;
        if (idOld !== null) oldPath = entry.previousFilename;
      }
    }
    if (parent === undefined || idOld === null) {
      let lines: string[] = [];
      try { lines = await version(w, idHere, `at ${short(sha)}`); } catch (err) { if (!(err instanceof Unreadable)) throw err; }
      return { kind: 'added', text: { old: () => undefined, new: (i) => lines[i] } };
    }
    const [before, now] = await Promise.all([version(w, idOld, `before ${short(sha)}`), version(w, idHere, `at ${short(sha)}`)]);
    return { kind: 'diff', changes: diffLines(before, now), text: { old: (i) => before[i], new: (i) => now[i] }, oldPath };
  } catch (err) {
    if (err instanceof Unreadable) return { kind: 'unreadable', text: err.message };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const oneLine = (s: string, max: number): string => Array.from(s.replace(/[\x00-\x1f\x7f]/g, ' ')).slice(0, max).join('');
const firstLine = (message: string): string => oneLine(message.split('\n')[0], 200);
const lines1 = (s: Span): string => `${s.start + 1}-${s.end}`;
const more = (ref: string, path: string, s: Span): string => `More: call again with ref=${ref}, path=${path}, startLine=${s.start + 1}, endLine=${s.end}`;
/** One diff line's text, cut at maxRowChars (never inside a surrogate pair) with the rest counted. */
const row = (text: string): string => {
  const max = HISTORY_LIMITS.maxRowChars;
  if (text.length <= max) return text;
  const c = text.charCodeAt(max - 1);
  const end = c >= 0xd800 && c <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}… (${n(text.length - end)} more characters)`;
};

/** A change as a diff block; `room` (characters) cuts it shorter, keeping at least one line, and says so. */
function diffBlock(lines: ExcerptLine[], room = Infinity): string[] {
  const nums = lines.flatMap((l) => [l.old ?? 0, l.new ?? 0]);
  const w = Math.max(1, ...nums.map((v) => String(v).length));
  const pad = (v: number | undefined): string => (v === undefined ? ' '.repeat(w) : String(v).padStart(w));
  const rows: string[] = [];
  for (const l of lines) {
    if (l.sign === '…') { rows.push(`  ${'…'.padStart(w)} ${'…'.padStart(w)}  (${l.text} unchanged line${l.text === '1' ? '' : 's'})`); continue; }
    rows.push(`${l.sign} ${pad(l.old)} ${pad(l.new)}  ${row(l.text)}`);
    if (l.noEol) rows.push('\\ No newline at end of file');
  }
  let shown = rows.slice(0, HISTORY_LIMITS.excerptLines);
  let size = 0;
  const fit = shown.findIndex((r) => (size += r.length + 1) > room);
  if (fit >= 0) {
    shown = shown.slice(0, Math.max(1, fit));
    shown.push(`... ${n(rows.length - shown.length)} more lines of this change (cut at the answer size limit)`);
  } else if (rows.length > shown.length) shown.push(`... ${n(rows.length - shown.length)} more lines of this change`);
  const ticks = Math.max(3, ...shown.map((r) => Math.max(0, ...(r.match(/`+/g) ?? []).map((m) => m.length + 1))));
  const fence = '`'.repeat(ticks);
  return [`${fence}diff`, ...shown, fence];
}

function resultBlock(r: Result, room = Infinity): string {
  const c = r.node;
  const where = r.before === null
    ? `lines ${lines1(r.here)} here; added in this commit`
    : `lines ${lines1(r.here)} here; lines ${lines1(r.before)} before (in ${short(r.parent!)}${r.pathBefore !== r.path ? `, as ${r.pathBefore}` : ''})`;
  const title = `${short(c.sha)}  ${c.date}  ${oneLine(c.authorName, 200)}  ${firstLine(c.message)}`;
  // The fences and the cut note take up to about 100 characters.
  return [title, where, ...diffBlock(r.lines, room - title.length - where.length - 100)].join('\n');
}

function endLine(t: Track): string {
  const e = t.end;
  if (!e) return 'No change to these lines in the examined history.';
  if (e.kind === 'origin') return `Origin: added in ${short(e.node.sha)} (${e.node.date}, ${oneLine(e.node.authorName, 200)})`;
  if (e.kind === 'stop') return e.text;
  return `${t.results.length === 0 ? 'No change to these lines in the examined history.\n' : ''}${more(e.ref, e.path, e.span)}`;
}

function render(head: string[], tracks: Track[], start: string, startPath: string): { text: string; cut: boolean } {
  const maxChars = HISTORY_LIMITS.maxTokens * 4;
  const out: string[] = [...head];
  let used = head.join('\n').length;
  let cut = false;
  let blocks = 0;
  tracks.forEach((t, k) => {
    const reserve = (tracks.length - k) * 300;
    const section = [`## lines ${lines1(t.asked)}`];
    let stopAt = -1;
    if (cut) stopAt = 0;
    else {
      for (let i = 0; i < t.results.length; i++) {
        const room = maxChars - used - section.join('\n').length - reserve;
        let block = resultBlock(t.results[i]);
        if (block.length > room) {
          if (blocks > 0) { stopAt = i; break; }
          // The answer's first commit is always shown (its change cut to fit), so a More line always moves past the commit the call started at.
          block = resultBlock(t.results[i], room);
        }
        section.push(block);
        blocks++;
      }
    }
    if (stopAt >= 0) {
      cut = true;
      const r = t.results[stopAt];
      section.push(`Answer size limit (about ${n(HISTORY_LIMITS.maxTokens)} tokens) reached.`);
      section.push(r ? more(r.node.sha.toLowerCase(), r.path, r.here) : more(start, startPath, t.asked));
    } else {
      section.push(endLine(t));
    }
    const text = section.join('\n\n');
    used += text.length + 2;
    out.push('', text);
  });
  return { text: out.join('\n'), cut };
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

function readRanges(args: Record<string, unknown>): Span[] | string {
  const single = args.startLine !== undefined || args.endLine !== undefined;
  if (single && args.ranges !== undefined) return 'give either startLine and endLine, or ranges, not both.';
  let raw: Array<{ startLine: unknown; endLine: unknown }>;
  if (single) {
    if (args.startLine === undefined || args.endLine === undefined) return 'give both startLine and endLine (or ranges).';
    raw = [{ startLine: args.startLine, endLine: args.endLine }];
  } else if (args.ranges !== undefined) {
    const list = args.ranges as unknown[];
    if (list.length > MAX_RANGES) return `"ranges" has ${list.length} ranges; at most ${MAX_RANGES}.`;
    for (const r of list) if (typeof r !== 'object' || r === null || Array.isArray(r)) return '"ranges" must hold objects { startLine, endLine }.';
    raw = list as Array<{ startLine: unknown; endLine: unknown }>;
  } else {
    return 'give the lines: startLine and endLine, or ranges.';
  }
  const spans: Span[] = [];
  for (const r of raw) {
    for (const k of ['startLine', 'endLine'] as const) {
      const v = r[k];
      if (typeof v !== 'number' || !Number.isInteger(v)) return `"${k}" must be an integer.`;
      if (v < 1) return `"${k}" must be at least 1.`;
    }
    const a = r.startLine as number;
    const b = r.endLine as number;
    if (b < a) return `endLine ${b} is before startLine ${a}.`;
    if (b - a + 1 > MAX_RANGE_LINES) return `lines ${a}-${b} are ${n(b - a + 1)} lines; at most ${n(MAX_RANGE_LINES)} per range.`;
    spans.push({ start: a - 1, end: b });
  }
  return spans;
}

function accessText(err: GitHubError): string {
  if (err.code === 'forbidden') {
    return `${TOOL}: GitHub refused access to the contents of ${err.org}/${err.repo}: the GitHub App needs the "Contents: read" and "Metadata: read" permissions (or the token lacks repo read).`;
  }
  return errorText(err, TOOL);
}

async function lineHistory(args: Record<string, unknown>, ctx: ServerContext, signal?: AbortSignal): Promise<{ result: ToolResult; cut: boolean }> {
  const fail = (text: string) => ({ result: toolError(text), cut: false });
  const root = sourcesRoot(ctx);
  if (!root) return { result: noSources(TOOL), cut: false };

  const spans = readRanges(args);
  if (typeof spans === 'string') return fail(`${TOOL}: ${spans}`);
  const input = args.path as string;
  if (input.includes('\0')) return fail(`${TOOL}: the path contains a NUL character.`);
  if (posix.isAbsolute(input)) return fail(`${TOOL}: "${input}" is an absolute path: give the path relative to the repo root (without the leading /).`);
  const path = posix.normalize(input).replace(/\/+$/, '');
  if (path === '..' || path.startsWith('../')) return fail(`${TOOL}: "${input}" leaves the repo root.`);
  if (path === '.' || path === '') return fail(`${TOOL}: "${input}" is the repo root; give the path of a file.`);
  if (path.split('/').some((s) => s.toLowerCase() === '.git')) return fail(`${TOOL}: "${input}" is inside .git, which is never served.`);
  const ref = typeof args.ref === 'string' ? args.ref : undefined;
  if (ref !== undefined && !validRef(ref)) return fail(`${TOOL}: "${ref}" is not a valid branch, tag or commit name.`);
  const maxCommits = (args.maxCommits as number | undefined) ?? 10;

  const repo = await resolveRepo(root, args.repo as string);
  if ('error' in repo) return fail(`${TOOL}: ${repo.error}`);
  const id = await repoIdentity(root, repo.name);
  if (!id) return fail(`${TOOL}: ${repo.name} has no GitHub origin; its history cannot be read.`);

  const client = githubClient();
  let start: string;
  let how: string;
  let lineCount: number;
  try {
    if (ref === undefined) {
      if (!id.commit) return fail(`${TOOL}: ${repo.name} is an empty repository (no commits).`);
      start = id.commit;
      how = 'the indexed commit, as read_file serves it';
      const local = await cloneFileLines(repo, path);
      if ('error' in local) return fail(`${TOOL}: ${local.error}`);
      lineCount = local.lines;
    } else {
      try {
        start = await client.resolveRef(id.org, id.repo, ref, signal);
      } catch (err) {
        if (err instanceof GitHubError && err.code === 'unknown_ref') {
          return fail(`${TOOL}: unknown ref "${ref}" in ${id.org}/${id.repo}: GitHub has no branch, tag or commit of that name.${id.defaultBranch ? ` The default branch is ${id.defaultBranch}.` : ''}`);
        }
        throw err;
      }
      how = `ref "${ref}"${start === id.commit ? ', the indexed commit' : ''}`;
      const fileId = (await client.fileIds(id.org, id.repo, path, [start], signal)).get(start) ?? null;
      if (fileId === null) return fail(`${TOOL}: Not found: ${path} at ${short(start)} (ref "${ref}") of ${id.org}/${id.repo}.`);
      let text: string;
      try {
        text = await client.blob(id.org, id.repo, fileId, signal, HISTORY_LIMITS.maxFileBytes);
      } catch (err) {
        if (err instanceof BlobTooLargeError) return fail(`${TOOL}: ${path} is over ${n(HISTORY_LIMITS.maxFileBytes)} bytes at ${short(start)}; its history is not read.`);
        throw err;
      }
      if (text.includes('\0')) return fail(`${TOOL}: ${path} is a binary file at ${short(start)}.`);
      lineCount = splitLines(text).length;
    }
  } catch (err) {
    if (err instanceof GitHubError) return fail(accessText(err));
    throw err;
  }
  for (const s of spans) {
    if (s.end > lineCount) return fail(`${TOOL}: lines ${lines1(s)} end past the end of ${path} at ${short(start)}, which has ${n(lineCount)} line${lineCount === 1 ? '' : 's'}.`);
  }

  const tracks: Track[] = spans.map((s) => ({ asked: s, span: { ...s }, results: [] }));
  let stopped: string | null;
  try {
    stopped = await walk({ client, org: id.org, repo: id.repo, start, path, tracks, maxCommits, deadline: Date.now() + HISTORY_LIMITS.timeoutMs, signal });
  } catch (err) {
    if (err instanceof GitHubError) return fail(accessText(err));
    if (signal?.aborted) return fail(`${TOOL}: cancelled by the client.`);
    throw err;
  }

  const head = [
    `# ${id.org}/${id.repo}/${path} · history of lines ${spans.map(lines1).join(', ')} from ${short(start)} (${how})`,
    'first-parent history; renames followed',
    ...(stopped ? [`Stopped early: ${stopped}; each open range says how to continue.`] : []),
  ];
  const { text, cut } = render(head, tracks, start, path);
  return { result: toolText(text), cut: cut || stopped !== null || tracks.some((t) => t.end?.kind === 'more') };
}

export async function handleLineHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (!fileToolsEnabled() || name !== TOOL) return null;
  const started = Date.now();
  const invalid = validateArgs(SCHEMA, args);
  let result: ToolResult;
  let cut = false;
  if (invalid) {
    result = toolError(`${name}: ${invalid}`);
  } else {
    try {
      ({ result, cut } = await lineHistory(args, ctx, signal));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      result = toolError(`${name} failed${code ? ` (${code})` : `: ${err instanceof Error ? err.message : String(err)}`}.`);
    }
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  historyMetrics.calls.inc({ outcome: result.isError ? 'error' : cut ? 'cut' : 'ok' });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
