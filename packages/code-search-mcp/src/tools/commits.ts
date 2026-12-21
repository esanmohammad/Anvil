/**
 * list_commits: the commit history of a repo from GitHub, live. The clones are
 * shallow, so history is never read from disk. since, until, path and ref are
 * sent to GitHub; author and query (which GitHub cannot filter by) are matched
 * here over the newest GITHUB_LIMITS.scanMax commits of the range.
 */

import { posix } from 'node:path';
import type { ServerContext } from '../server.js';
import { repoIdentity } from '../repo-identity.js';
import { metrics } from '../observability/metrics.js';
import { GITHUB_LIMITS, GitHubError, validRef, type CommitRow } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import { fileToolsEnabled, n, noSources, repoProp, resolveRepo, sourcesRoot } from './files.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const COMMIT_TOOLS = [
  {
    name: 'list_commits',
    description: 'Commits of a repo, newest first, from GitHub (live, not the 2-hourly index). Filters: ref (branch, tag or commit; default: the default branch), since and until (ISO 8601 such as 2026-12-01 or 2026-12-01T10:00:00Z, or relative: "30 days ago", "2 weeks ago", "yesterday", "today", "last week"; without a time zone, UTC), author (part of the author\'s name or email, case-insensitive), query (part of the commit message, case-insensitive), path (only commits touching this file or directory). author and query look through the newest 1,000 commits of the range. Each row: commit (12 characters), commit date (UTC), author name, first line of the message.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        ref: { type: 'string', minLength: 1, description: 'Branch, tag or commit (full or at least 7 characters) to list from (default: the default branch)' },
        since: { type: 'string', minLength: 1 },
        until: { type: 'string', minLength: 1 },
        author: { type: 'string', minLength: 1 },
        query: { type: 'string', minLength: 1 },
        path: { type: 'string', minLength: 1, description: 'File or directory relative to the repo root' },
        page: { type: 'integer', minimum: 1, maximum: 1000 },
        perPage: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['repo'],
    },
  },
];

export function registerCommitTools() {
  return fileToolsEnabled() ? COMMIT_TOOLS : [];
}

const SCHEMA = COMMIT_TOOLS[0].inputSchema as InputSchema;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

export const DATE_FORMS = 'YYYY-MM-DD, YYYY-MM-DDTHH:MM[:SS] with Z or ±HH:MM (UTC without one), now, today, yesterday, "<n> seconds|minutes|hours|days|weeks|months|years ago" (n from 1 to 9999), "last day|week|month|year"';

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** `ms` minus `count` calendar months, in UTC, the day of the month clamped to the target month's length. */
function minusMonths(ms: number, count: number): number {
  const d = new Date(ms);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() - count;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const day = Math.min(d.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return Date.UTC(year, month, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

const UNIT_MS: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };

/** `input` as an ISO 8601 UTC time (second precision) under the grammar of DATE_FORMS, or null. */
export function parseWhen(input: string, nowMs: number): string | null {
  const v = input.trim().toLowerCase().replace(/\s+/g, ' ');
  const abs = /^(\d{4})-(\d{2})-(\d{2})(?:t(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(z|[+-]\d{2}:\d{2})?)?$/.exec(v);
  if (abs) {
    const [y, mo, d, h, mi, s] = [abs[1], abs[2], abs[3], abs[4] ?? 0, abs[5] ?? 0, abs[6] ?? 0].map(Number);
    const zone = abs[7];
    const offset = zone && zone !== 'z' ? (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) : 0;
    const utc = Date.UTC(y, mo - 1, d, h, mi, s);
    const back = new Date(utc);
    if (mo < 1 || mo > 12 || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
    if (zone && zone !== 'z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return null;
    return iso(utc - offset * 60_000);
  }
  if (v === 'now') return iso(nowMs);
  if (v === 'today' || v === 'yesterday') {
    const d = new Date(nowMs);
    return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - (v === 'yesterday' ? UNIT_MS.day : 0));
  }
  const rel = /^(?:(\d{1,4}) (second|minute|hour|day|week|month|year)s? ago|last (day|week|month|year))$/.exec(v);
  if (!rel) return null;
  const count = rel[1] ? Number(rel[1]) : 1;
  const unit = rel[2] ?? rel[3];
  if (count < 1) return null;
  if (unit === 'month') return iso(minusMonths(nowMs, count));
  if (unit === 'year') return iso(minusMonths(nowMs, count * 12));
  return iso(nowMs - count * UNIT_MS[unit]);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const oneLine = (s: string, max: number): string => Array.from(s.replace(/[\x00-\x1f\x7f]/g, ' ')).slice(0, max).join('');
const firstLine = (message: string): string => oneLine(message.split('\n')[0], 200);
const hhmm = (d: Date): string => d.toISOString().slice(11, 16);

export function errorText(err: GitHubError, tool: string): string {
  const where = `${err.org}/${err.repo}`;
  switch (err.code) {
    case 'not_found':
      return `${tool}: GitHub returned 404 for ${where}: the repo was renamed or deleted after the last sync, or the GitHub App cannot see it${err.fallback ? ` (the App is not installed on ${err.org})` : ''}.`;
    case 'rate_limited':
      return `${tool}: the GitHub API rate limit for ${err.org} is used up; ${err.resetAt ? `it resets at ${hhmm(err.resetAt)} UTC. Retry after that.` : 'retry later.'}`;
    case 'secondary_rate_limited':
      return `${tool}: GitHub asked to slow down; retry in ${err.retryAfterS ?? 60} s.`;
    case 'budget':
      return `${tool}: GitHub API budget for ${err.org} is low (${err.remaining} calls left until ${err.resetAt ? hhmm(err.resetAt) : '?'} UTC); it is kept for the repo sync. Retry after that.`;
    case 'no_credentials':
      return `${tool}: not available on this server: no GitHub credentials (GITHUB_APP_* or GITHUB_TOKEN).`;
    case 'timeout':
      return `${tool}: GitHub did not answer within ${GITHUB_LIMITS.timeoutMs / 1000} s; retry, or narrow with since, until or path.`;
    case 'unauthorized':
      return `${tool}: GitHub rejected this server's credentials: ${err.message}.`;
    case 'forbidden':
      return `${tool}: GitHub refused access to ${where} (403): the GitHub App may lack access to it.`;
    default:
      return `${tool}: ${err.message}.`;
  }
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

async function listCommits(args: Record<string, unknown>, ctx: ServerContext, signal?: AbortSignal): Promise<ToolResult> {
  const tool = 'list_commits';
  const root = sourcesRoot(ctx);
  if (!root) return noSources(tool);
  const repo = await resolveRepo(root, args.repo as string);
  if ('error' in repo) return toolError(`${tool}: ${repo.error}`);
  const id = await repoIdentity(root, repo.name);
  if (!id) return toolError(`${tool}: ${repo.name} has no GitHub origin; its history cannot be listed.`);

  let path: string | undefined;
  if (typeof args.path === 'string') {
    const input = args.path;
    if (input.includes('\0')) return toolError(`${tool}: the path contains a NUL character.`);
    if (posix.isAbsolute(input)) return toolError(`${tool}: "${input}" is an absolute path: give the path relative to the repo root (without the leading /).`);
    const rel = posix.normalize(input).replace(/\/+$/, '').replace(/^\.$/, '');
    if (rel === '..' || rel.startsWith('../')) return toolError(`${tool}: "${input}" leaves the repo root.`);
    if (rel.split('/').some((s) => s.toLowerCase() === '.git')) return toolError(`${tool}: "${input}" is inside .git, which is never served.`);
    if (rel) path = rel;
  }

  const nowMs = Date.now();
  const when: Record<'since' | 'until', string | undefined> = { since: undefined, until: undefined };
  for (const k of ['since', 'until'] as const) {
    if (typeof args[k] !== 'string') continue;
    const parsed = parseWhen(args[k] as string, nowMs);
    if (!parsed) return toolError(`${tool}: cannot read ${k} "${args[k]}". Accepted forms: ${DATE_FORMS}.`);
    when[k] = parsed;
  }
  if (when.since && when.until && when.since > when.until) {
    return toolError(`${tool}: "since" (${when.since}) is after "until" (${when.until}).`);
  }

  const ref = typeof args.ref === 'string' ? args.ref : undefined;
  if (ref !== undefined && !validRef(ref)) return toolError(`${tool}: "${ref}" is not a valid branch, tag or commit name.`);

  const page = (args.page as number | undefined) ?? 1;
  const perPage = (args.perPage as number | undefined) ?? 50;
  const author = typeof args.author === 'string' ? args.author.toLowerCase() : undefined;
  const query = typeof args.query === 'string' ? args.query.toLowerCase() : undefined;
  const branch = id.defaultBranch;

  const all = AbortSignal.any([AbortSignal.timeout(GITHUB_LIMITS.timeoutMs), ...(signal ? [signal] : [])]);
  const client = githubClient();
  let sha: string | undefined;
  let rows: CommitRow[] = [];
  let more = false;
  let capped = false;
  let empty = false;
  try {
    if (ref !== undefined) {
      try {
        sha = await client.resolveRef(id.org, id.repo, ref, all);
      } catch (err) {
        if (err instanceof GitHubError && err.code === 'unknown_ref') {
          return toolError(`${tool}: unknown ref "${ref}" in ${id.org}/${id.repo}: GitHub has no branch, tag or commit of that name.${branch ? ` The default branch is ${branch}.` : ''}`);
        }
        throw err;
      }
    }
    const base = { sha, path, since: when.since, until: when.until };
    if (!author && !query) {
      const r = await client.listCommitsPage(id.org, id.repo, { ...base, perPage, page }, all);
      rows = r.rows;
      more = r.hasNext;
    } else {
      const matches: CommitRow[] = [];
      const need = page * perPage + 1;
      const maxPages = Math.ceil(GITHUB_LIMITS.scanMax / 100);
      let scanned = 0;
      let next = 1;
      let hasNext = true;
      while (hasNext && matches.length < need && scanned < GITHUB_LIMITS.scanMax && next <= maxPages) {
        const batch = Array.from({ length: Math.min(3, maxPages - next + 1) }, (_, i) => next + i);
        next += batch.length;
        const got = await Promise.all(batch.map((p) => client.listCommitsPage(id.org, id.repo, { ...base, perPage: 100, page: p }, all)));
        for (const r of got) {
          for (const row of r.rows.slice(0, GITHUB_LIMITS.scanMax - scanned)) {
            scanned++;
            if (author && !`${row.authorName} <${row.authorEmail}>`.toLowerCase().includes(author)) continue;
            if (query && !row.message.toLowerCase().includes(query)) continue;
            matches.push(row);
          }
          hasNext = r.hasNext;
          if (!hasNext || matches.length >= need || scanned >= GITHUB_LIMITS.scanMax) break;
        }
      }
      rows = matches.slice((page - 1) * perPage, page * perPage);
      more = matches.length >= need;
      capped = !more && hasNext && scanned >= GITHUB_LIMITS.scanMax;
    }
  } catch (err) {
    if (err instanceof GitHubError) {
      if (err.code !== 'empty_repo') return toolError(errorText(err, tool));
      empty = true;
    } else if (signal?.aborted) {
      return toolError(`${tool}: cancelled by the client.`);
    } else {
      throw err;
    }
  }

  const defaultForms = new Set(['HEAD', branch, branch && `refs/heads/${branch}`, branch && `heads/${branch}`]);
  const filters = [
    when.since && `since ${when.since}`,
    when.until && `until ${when.until}`,
    typeof args.author === 'string' && `author "${args.author}"`,
    typeof args.query === 'string' && `query "${args.query}"`,
    path && `path ${path}`,
  ].filter(Boolean);
  const head = [
    `# ${id.org}/${id.repo} · commits`,
    `Ref: ${ref === undefined ? `the default branch${branch ? ` (${branch})` : ''}` : `"${ref}" → ${sha!.slice(0, 12)}`} · Filters: ${filters.length > 0 ? filters.join(' · ') : 'none'}`,
  ];
  if (id.commit && (ref === undefined || defaultForms.has(ref) || sha === id.commit)) {
    head.push(`Search index: ${branch ?? 'HEAD'} at ${id.commit.slice(0, 12)} (synced about every 2 hours)`);
  }
  const note = capped
    ? ['', `Note: author and query were matched against the newest ${n(GITHUB_LIMITS.scanMax)} commits of the range (GitHub cannot filter by them); older commits were not searched: narrow with since, until or path.`]
    : [];
  if (empty) return toolText([...head, '0 commits: the repository is empty.'].join('\n'));
  if (rows.length === 0) {
    head.push(page > 1 ? `No commits on page ${page}: there are fewer matching commits.` : '0 commits match.');
    return toolText([...head, ...note].join('\n'));
  }
  head.push(`${n(rows.length)} commit${rows.length === 1 ? '' : 's'} · page ${page}, ${perPage} per page · ${more ? `more: page ${page + 1}` : 'last page'}`);
  const lines = rows.map((r) => `${r.sha.slice(0, 12)}  ${r.date}  ${oneLine(r.authorName, 200)}  ${firstLine(r.message)}${id.commit && r.sha.toLowerCase() === id.commit ? '  (indexed)' : ''}`);
  return toolText([...head, '', ...lines, ...note].join('\n'));
}

export async function handleCommitTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (!fileToolsEnabled() || name !== 'list_commits') return null;
  const started = Date.now();
  const invalid = validateArgs(SCHEMA, args);
  let result: ToolResult;
  if (invalid) {
    result = toolError(`${name}: ${invalid}`);
  } else {
    try {
      result = await listCommits(args, ctx, signal);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      result = toolError(`${name} failed${code ? ` (${code})` : `: ${err instanceof Error ? err.message : String(err)}`}.`);
    }
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
