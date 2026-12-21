/**
 * get_commit_pull_requests and get_pull_request: the pull requests behind
 * commits, from GitHub's GraphQL API, live. They answer "why does this code
 * look like this" after get_line_history named the commits: which PRs a batch
 * of commits belong to (with labels), and one PR in full (description, labels,
 * linked issues, changed files). Every answer is bounded and says what was cut.
 */

import type { ServerContext } from '../server.js';
import { repoIdentity, type RepoIdentity } from '../repo-identity.js';
import { Counter, metrics, registry } from '../observability/metrics.js';
import { GITHUB_LIMITS, GitHubError } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import { errorText } from './commits.js';
import { fileToolsEnabled, n, noSources, repoProp, resolveRepo, sourcesRoot } from './files.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Mutable only so tests can reach them with small inputs. */
export const COMMIT_PR_LIMITS = {
  /** Commits one call takes. */
  maxCommits: 50,
  /** Output cap in approximate tokens (characters / 4). */
  maxTokens: 10_000,
};
export const PR_LIMITS = {
  maxTokens: 12_000,
  /** Characters of the description shown. */
  maxBodyChars: 20_000,
  /** Changed files listed. */
  maxFiles: 100,
  /** Issues and pull requests named in the description that are looked up. */
  maxRefs: 20,
  /** Those listed beyond maxRefs, not looked up; the rest are counted. */
  maxUnresolvedRefs: 20,
};

const PR_TOOLS = [
  {
    name: 'get_commit_pull_requests',
    description: 'The pull requests that contain commits, for up to 50 commits of a repo in one call (live from GitHub, one request). Use it after get_line_history to learn which pull requests introduced the commits, with their labels. Per commit, in input order: the commit (12 characters) and its first line, then one line per pull request (merged into the default branch first, then newest number first): number, state, merge date and base branch, title, labels, URL; or "no pull request" / "unknown commit". At most 5 pull requests are shown per commit (the rest are counted). Then get_pull_request reads one in full.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        commits: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' }, description: 'Commits: full SHAs or at least 7 hex characters; 1 to 50, duplicates ignored' },
      },
      required: ['repo', 'commits'],
    },
  },
  {
    name: 'get_pull_request',
    description: 'One pull request of a repo in full, from GitHub (live): title, state, merge date and merge commit, base and head branch (fork shown), author, dates, labels, review decision and latest reviews, size, the issues it closes, other issues and pull requests its description mentions (looked up: title, state, labels), ticket keys of other trackers mentioned (listed, not fetched), the description (up to 20,000 characters) and the changed files (up to 100). No diff and no comments. Find the number with get_commit_pull_requests.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        number: { type: 'integer', minimum: 1, description: 'Pull request number' },
      },
      required: ['repo', 'number'],
    },
  },
];

export function registerPullRequestTools() {
  return fileToolsEnabled() ? PR_TOOLS : [];
}

const SCHEMAS = new Map(PR_TOOLS.map((t) => [t.name, t.inputSchema as InputSchema]));

const callCounters = {
  get_commit_pull_requests: registry.register(new Counter('code_search_get_commit_pull_requests_total', 'get_commit_pull_requests calls by outcome (ok, invalid, a GitHub error code, error).')),
  get_pull_request: registry.register(new Counter('code_search_get_pull_request_total', 'get_pull_request calls by outcome (ok, invalid, a GitHub error code, error).')),
};

// ---------------------------------------------------------------------------
// Text helpers and errors
// ---------------------------------------------------------------------------

const oneLine = (s: string, max: number): string => {
  const chars = Array.from(s.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
};
const labelsOf = (conn: any): string => {
  const names: string[] = (conn?.nodes ?? []).map((l: any) => oneLine(String(l?.name ?? ''), 60)).filter(Boolean);
  return names.length > 0 ? names.join(', ') : 'none';
};
const loginOf = (a: any): string => oneLine(String(a?.login ?? 'ghost'), 80);
const date = (v: unknown): string => (typeof v === 'string' && v ? v : '?');
const capChars = (tokens: number): number => tokens * 4;

/** The tool's error text for a failed GitHub call; a permission refusal names the permission the App needs. */
export function pullRequestErrorText(err: GitHubError, tool: string): string {
  const where = `${err.org}/${err.repo}`;
  if (err.code === 'forbidden') {
    return `${tool}: GitHub refused access to pull requests of ${where}: the GitHub App needs the "Pull requests: read" permission (or the token lacks repo read).`;
  }
  if (err.code === 'timeout') return `${tool}: GitHub did not answer within ${GITHUB_LIMITS.timeoutMs / 1000} s; retry.`;
  return errorText(err, tool);
}

type Resolved = { id: RepoIdentity } | { error: ToolResult };

async function resolve(tool: string, ctx: ServerContext, repoArg: string): Promise<Resolved> {
  const root = sourcesRoot(ctx);
  if (!root) return { error: noSources(tool) };
  const repo = await resolveRepo(root, repoArg);
  if ('error' in repo) return { error: toolError(`${tool}: ${repo.error}`) };
  const id = await repoIdentity(root, repo.name);
  if (!id) return { error: toolError(`${tool}: ${repo.name} has no GitHub origin; its pull requests cannot be read.`) };
  return { id };
}

// ---------------------------------------------------------------------------
// get_commit_pull_requests
// ---------------------------------------------------------------------------

const PRS_PER_COMMIT = 5;
/** Pull requests read per commit, to pick the PRS_PER_COMMIT shown (GitHub's order is by creation, oldest first). */
const PRS_READ_PER_COMMIT = 20;

function commitsQuery(count: number): string {
  const decl = ['$owner: String!', '$name: String!', ...Array.from({ length: count }, (_, i) => `$s${i}: String!`)];
  const aliases = Array.from({ length: count }, (_, i) => `c${i}: object(expression: $s${i}) { ... on Commit { oid committedDate messageHeadline associatedPullRequests(first: ${PRS_READ_PER_COMMIT}, orderBy: { field: CREATED_AT, direction: ASC }) { totalCount nodes { number title state isDraft mergedAt url baseRefName headRefName author { login } labels(first: 10) { nodes { name } } } } } }`);
  return `query(${decl.join(', ')}) { repository(owner: $owner, name: $name) { defaultBranchRef { name } ${aliases.join(' ')} } }`;
}

function pullLine(p: any): string {
  const merged = p.state === 'MERGED' || (typeof p.mergedAt === 'string' && p.mergedAt);
  const state = merged ? `merged ${date(p.mergedAt)} into ${oneLine(String(p.baseRefName ?? '?'), 100)}` : String(p.state ?? '?').toLowerCase();
  return `  #${p.number} ${state}${p.isDraft ? ' (draft)' : ''} ${oneLine(String(p.title ?? ''), 300)} — labels: ${labelsOf(p.labels)} — ${p.url}`;
}

async function commitPullRequests(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, out: { outcome: string }): Promise<ToolResult> {
  const tool = 'get_commit_pull_requests';
  const raw = args.commits as unknown[];
  if (raw.length > COMMIT_PR_LIMITS.maxCommits) return toolError(`${tool}: "commits" has ${raw.length} entries; at most ${COMMIT_PR_LIMITS.maxCommits} per call.`);
  const shas: string[] = [];
  for (const c of raw) {
    const s = String(c).trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(s)) return toolError(`${tool}: "${oneLine(String(c), 60)}" is not a commit: give 7 to 40 hex characters.`);
    if (!shas.includes(s)) shas.push(s);
  }

  const found = await resolve(tool, ctx, args.repo as string);
  if ('error' in found) return found.error;
  const { id } = found;
  const where = `${id.org}/${id.repo}`;

  const all = AbortSignal.any([AbortSignal.timeout(GITHUB_LIMITS.timeoutMs), ...(signal ? [signal] : [])]);
  const variables: Record<string, unknown> = { owner: id.org, name: id.repo };
  shas.forEach((s, i) => { variables[`s${i}`] = s; });
  const { data, errors } = await githubClient().queryRepo(id.org, id.repo, commitsQuery(shas.length), variables, all);
  const repo = data.repository;
  const defaultBranch: string | undefined = repo?.defaultBranchRef?.name ?? id.defaultBranch;

  const blocks = shas.map((input, i) => {
    const node = repo?.[`c${i}`];
    if (!node || typeof node.oid !== 'string') {
      const e = (errors as any[]).find((x) => Array.isArray(x?.path) && x.path[1] === `c${i}`);
      if (e && /ambiguous/i.test(String(e.message))) return `${input} ambiguous short sha: give more characters`;
      if (e && e.type !== 'NOT_FOUND') return `${input} could not be read: ${oneLine(String(e.message ?? ''), 200)}`;
      return `${input} unknown commit`;
    }
    const conn = node.associatedPullRequests;
    const pulls: any[] = Array.isArray(conn?.nodes) ? [...conn.nodes] : [];
    const merged = (p: any): boolean => p.state === 'MERGED' && p.baseRefName === defaultBranch;
    pulls.sort((a, b) => Number(merged(b)) - Number(merged(a)) || Number(b.number) - Number(a.number));
    const rows = [`${node.oid.slice(0, 12)} ${oneLine(String(node.messageHeadline ?? ''), 200)}`];
    if (pulls.length === 0) rows.push('  no pull request');
    else rows.push(...pulls.slice(0, PRS_PER_COMMIT).map(pullLine));
    const total = Number(conn?.totalCount ?? pulls.length);
    const shown = Math.min(pulls.length, PRS_PER_COMMIT);
    if (total > shown) rows.push(`  (+${total - shown} more pull requests)`);
    return rows.join('\n');
  });

  const dupes = raw.length - shas.length;
  const head = [`# ${where} · pull requests of ${n(shas.length)} commit${shas.length === 1 ? '' : 's'}`];
  if (dupes > 0) head.push(`Note: ${dupes} repeated commit${dupes === 1 ? '' : 's'} ignored.`);
  const cap = capChars(COMMIT_PR_LIMITS.maxTokens);
  let size = head.join('\n').length;
  let shown = 0;
  while (shown < blocks.length && (shown === 0 || size + blocks[shown].length + 1 <= cap)) size += blocks[shown++].length + 1;
  const lines = [...head, ...blocks.slice(0, shown)];
  if (shown < blocks.length) {
    lines.push(`Cut: the output limit (${n(COMMIT_PR_LIMITS.maxTokens)} tokens) was reached after ${shown} of ${blocks.length} commits. Ask again for: ${shas.slice(shown).join(', ')}`);
  }
  out.outcome = 'ok';
  return toolText(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// get_pull_request
// ---------------------------------------------------------------------------

const CLOSING_ISSUES = ' closingIssuesReferences(first: 20) { nodes { number title state url repository { nameWithOwner } labels(first: 10) { nodes { name } } } }';
const prQuery = (withIssues: boolean): string => `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { number title state isDraft url createdAt mergedAt closedAt author { login } mergedBy { login } baseRefName headRefName headRepository { nameWithOwner } mergeCommit { oid } body additions deletions changedFiles reviewDecision labels(first: 20) { nodes { name } } latestReviews(first: 20) { nodes { author { login } state submittedAt } } comments { totalCount } reviewThreads { totalCount } commits { totalCount } files(first: 100) { totalCount nodes { path additions deletions changeType } }${withIssues ? CLOSING_ISSUES : ''} } } }`;
const NO_ISSUES_READ = 'the token lacks issues: read';

export interface Ref { org: string; repo: string; number: number }

const GITHUB_URL = /https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d{1,8})(?!\d)/;
const CROSS_REF = /(?<![\w/.-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#(\d{1,8})\b/;
const LOCAL_REF = /(?<![\w&#/.-])#(\d{1,8})\b/;
const ANY_REF = new RegExp(`${GITHUB_URL.source}|${CROSS_REF.source}|${LOCAL_REF.source}`, 'g');

/** Issues and pull requests a text names (#N, owner/repo#N, a github.com issues or pull URL), in order of first appearance, `self` (org/repo of the text) for the bare form. */
export function referencesIn(text: string, self: { org: string; repo: string }): Ref[] {
  const refs: Ref[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(ANY_REF)) {
    const [org, repo, num] = m[1] ? [m[1], m[2], m[3]] : m[4] ? [m[4], m[5], m[6]] : [self.org, self.repo, m[7]];
    const number = Number(num);
    const key = `${org}/${repo}#${number}`.toLowerCase();
    if (number < 1 || seen.has(key)) continue;
    seen.add(key);
    refs.push({ org, repo, number });
  }
  return refs;
}

/** Prefixes of look-alikes: encodings, hashes, standards, security ids. */
const NOT_TICKET = new Set(['UTF', 'ISO', 'SHA', 'RFC', 'HTTP', 'TLS', 'SSL', 'AES', 'CVE', 'CWE', 'PEP', 'IEEE']);
const TICKET_KEY = /(?<![A-Za-z0-9_])([A-Z][A-Z0-9]{1,9})-\d{1,7}(?![A-Za-z0-9_])/g;

/** Keys such as ABC-123 in `text`, in order of first appearance, without the look-alikes of NOT_TICKET. */
export function ticketKeysIn(text: string): string[] {
  const keys: string[] = [];
  for (const m of text.matchAll(TICKET_KEY)) {
    if (!NOT_TICKET.has(m[1]) && !keys.includes(m[0])) keys.push(m[0]);
  }
  return keys;
}

const CHANGE = new Map([['ADDED', 'A'], ['MODIFIED', 'M'], ['DELETED', 'D'], ['RENAMED', 'R'], ['COPIED', 'C'], ['CHANGED', 'T']]);

function refLine(kind: string, org: string, repo: string, node: any): string {
  const merged = node.state === 'MERGED';
  const state = String(node.state ?? '?').toLowerCase() + (node.isDraft && !merged ? ' draft' : '');
  return `  - ${org}/${repo}#${node.number} ${kind}, ${state}: ${oneLine(String(node.title ?? ''), 300)} — labels: ${labelsOf(node.labels)} — ${node.url}`;
}

const REF_QUERY = (count: number): string => {
  const decl = Array.from({ length: count }, (_, i) => `$o${i}: String!, $n${i}: String!, $i${i}: Int!`).join(', ');
  const aliases = Array.from({ length: count }, (_, i) => `r${i}: repository(owner: $o${i}, name: $n${i}) { issueOrPullRequest(number: $i${i}) { __typename ... on Issue { number title state url labels(first: 10) { nodes { name } } } ... on PullRequest { number title state isDraft url labels(first: 10) { nodes { name } } } } }`);
  return `query(${decl}) { ${aliases.join(' ')} }`;
};

/** The lines for `refs`: looked up with one GraphQL call per org (the PR's own org is the usual and only one), the others listed unresolved. */
async function describeRefs(refs: Ref[], self: RepoIdentity, signal: AbortSignal): Promise<string[]> {
  const client = githubClient();
  const lines: string[] = [];
  const byOrg = new Map<string, Ref[]>();
  const unresolved = (r: Ref, why: string): string => `  - ${r.org}/${r.repo}#${r.number} (not looked up: ${why})`;
  const looked = refs.slice(0, PR_LIMITS.maxRefs);
  const groups: Ref[][] = [];
  for (const r of looked) {
    const key = r.org.toLowerCase();
    if (!byOrg.has(key)) { byOrg.set(key, []); groups.push(byOrg.get(key)!); }
    byOrg.get(key)!.push(r);
  }
  const results = new Map<Ref, string>();
  for (const group of groups) {
    const org = group[0].org;
    if (org.toLowerCase() !== self.org.toLowerCase() && !(await client.hasCredentialsFor(org, signal))) {
      for (const r of group) results.set(r, unresolved(r, `no GitHub credentials for ${org}`));
      continue;
    }
    const variables: Record<string, unknown> = {};
    group.forEach((r, i) => { variables[`o${i}`] = r.org; variables[`n${i}`] = r.repo; variables[`i${i}`] = r.number; });
    try {
      const { data } = await client.queryRepo(org, group[0].repo, REF_QUERY(group.length), variables, signal);
      group.forEach((r, i) => {
        const node = data[`r${i}`]?.issueOrPullRequest;
        results.set(r, node ? refLine(node.__typename === 'PullRequest' ? 'pull request' : 'issue', r.org, r.repo, node) : unresolved(r, 'not found, or not visible to this server'));
      });
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      for (const r of group) results.set(r, unresolved(r, `GitHub answered: ${err.code}`));
    }
  }
  for (const r of looked) lines.push(results.get(r)!);
  const listed = PR_LIMITS.maxRefs + PR_LIMITS.maxUnresolvedRefs;
  for (const r of refs.slice(PR_LIMITS.maxRefs, listed)) lines.push(unresolved(r, `over the limit of ${PR_LIMITS.maxRefs} references per call`));
  if (refs.length > listed) lines.push(`  +${n(refs.length - listed)} more references in the description (not looked up)`);
  return lines;
}

/** `text` cut to `max` characters (never inside a surrogate pair). */
const cutAt = (text: string, max: number): string => {
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return text.slice(0, end);
};

async function pullRequest(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, out: { outcome: string }): Promise<ToolResult> {
  const tool = 'get_pull_request';
  const number = args.number as number;
  const found = await resolve(tool, ctx, args.repo as string);
  if ('error' in found) return found.error;
  const { id } = found;
  const where = `${id.org}/${id.repo}`;

  const all = AbortSignal.any([AbortSignal.timeout(GITHUB_LIMITS.timeoutMs), ...(signal ? [signal] : [])]);
  const client = githubClient();
  const variables = { owner: id.org, name: id.repo, number };
  let data: any;
  let issuesRefused = false;
  try {
    ({ data } = await client.queryRepo(id.org, id.repo, prQuery(true), variables, all));
  } catch (err) {
    // A refusal inside GraphQL may be the issue nodes only: ask again without them; a refusal of the pull request itself repeats and is the error.
    if (!(err instanceof GitHubError) || err.code !== 'forbidden' || err.status !== 200) throw err;
    ({ data } = await client.queryRepo(id.org, id.repo, prQuery(false), variables, all));
    issuesRefused = true;
  }
  const pr = data.repository?.pullRequest;
  if (!pr) return toolError(`${tool}: ${where} has no pull request #${number}: the number does not exist, or it is an issue (pull requests and issues share the numbering).`);

  const merged = pr.state === 'MERGED';
  const fork = pr.headRepository?.nameWithOwner as string | undefined;
  const isFork = fork !== undefined && fork.toLowerCase() !== where.toLowerCase();
  const closing: any[] = pr.closingIssuesReferences?.nodes ?? [];
  const closingKeys = new Set(closing.map((c) => `${String(c.repository?.nameWithOwner).toLowerCase()}#${c.number}`));
  const body = typeof pr.body === 'string' ? pr.body.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ') : '';
  const refs = referencesIn(`${pr.title ?? ''}\n${body}`, id)
    .filter((r) => !(r.number === number && `${r.org}/${r.repo}`.toLowerCase() === where.toLowerCase()) && !closingKeys.has(`${r.org}/${r.repo}#${r.number}`.toLowerCase()));
  const keys = ticketKeysIn(`${pr.title ?? ''}\n${pr.headRefName ?? ''}\n${body}`);

  const head: string[] = [
    `# ${where}#${pr.number} · ${oneLine(String(pr.title ?? ''), 300)}`,
    `URL: ${pr.url}`,
    `State: ${String(pr.state ?? '?').toLowerCase()}${pr.isDraft ? ' (draft)' : ''}${merged ? ` ${date(pr.mergedAt)}${pr.mergedBy ? ` by ${loginOf(pr.mergedBy)}` : ''}` : pr.closedAt ? ` ${date(pr.closedAt)}` : ''}${pr.mergeCommit?.oid ? ` · merge commit ${pr.mergeCommit.oid}` : ''}`,
    `Branches: ${oneLine(String(pr.baseRefName ?? '?'), 200)} <- ${oneLine(String(pr.headRefName ?? '?'), 200)}${isFork ? ` (fork ${fork})` : fork === undefined ? ' (fork repository deleted)' : ''}`,
    `Author: ${loginOf(pr.author)} · created ${date(pr.createdAt)}`,
    `Labels: ${labelsOf(pr.labels)}`,
    `Review: ${pr.reviewDecision ? String(pr.reviewDecision).toLowerCase() : 'no decision'}`,
    ...(pr.latestReviews?.nodes ?? []).map((r: any) => `  - ${loginOf(r.author)} ${String(r.state ?? '?').toLowerCase()} ${date(r.submittedAt)}`),
    `Size: ${n(Number(pr.changedFiles ?? 0))} files, +${n(Number(pr.additions ?? 0))} -${n(Number(pr.deletions ?? 0))} · ${n(Number(pr.commits?.totalCount ?? 0))} commits · ${n(Number(pr.comments?.totalCount ?? 0))} comments · ${n(Number(pr.reviewThreads?.totalCount ?? 0))} review threads`,
    issuesRefused ? `Closes: not read (linked issues could not be read: ${NO_ISSUES_READ})` : closing.length === 0 ? 'Closes: none' : 'Closes:',
    ...closing.map((c) => refLine('issue', ...(String(c.repository?.nameWithOwner).split('/') as [string, string]), c)),
  ];
  if (refs.length > 0 && issuesRefused) head.push(`Also mentioned in the title or description (not looked up: ${NO_ISSUES_READ}): ${refs.slice(0, PR_LIMITS.maxRefs).map((r) => `${r.org}/${r.repo}#${r.number}`).join(', ')}${refs.length > PR_LIMITS.maxRefs ? `, +${n(refs.length - PR_LIMITS.maxRefs)} more` : ''}`);
  else if (refs.length > 0) head.push('Also mentioned in the title or description:', ...(await describeRefs(refs, id, all)));
  if (keys.length > 0) head.push(`Ticket keys mentioned (not fetched): ${keys.slice(0, 30).join(', ')}${keys.length > 30 ? `, +${keys.length - 30} more` : ''}`);

  const files: any[] = pr.files?.nodes ?? [];
  const fileTotal = Number(pr.files?.totalCount ?? files.length);
  const fileLines = files.slice(0, PR_LIMITS.maxFiles).map((f) => `  ${CHANGE.get(String(f.changeType)) ?? '?'} ${oneLine(String(f.path ?? ''), 300)} (+${f.additions ?? 0} -${f.deletions ?? 0})`);

  // The head leaves at least 1,000 characters to the description and the files (only many long references and
  // closing issues come near that); past it, its last lines are cut and counted.
  const headMax = capChars(PR_LIMITS.maxTokens) - 1_000;
  if (head.join('\n').length > headMax) {
    let keep = 1;
    for (let size = head[0].length; keep < head.length && size + head[keep].length + 1 <= headMax - 200; keep++) size += head[keep].length + 1;
    head.splice(keep, head.length - keep, `[${head.length - keep} more lines cut at the output limit: ${pr.url}]`);
  }
  // The description and the file list share what the cap leaves after the head: the description gets what the files do not need (at least 500 characters).
  const room = capChars(PR_LIMITS.maxTokens) - head.join('\n').length - 400;
  const filesWanted = fileLines.reduce((sum, l) => sum + l.length + 1, 0);
  const bodyMax = Math.min(PR_LIMITS.maxBodyChars, Math.max(500, room - Math.min(filesWanted, 12_000)));
  const shownBody = body.length > bodyMax ? cutAt(body, bodyMax) : body;
  const lines = [...head, `Description:${body.trim() ? '' : ' (none)'}`];
  if (body.trim()) lines.push(shownBody.trimEnd());
  if (shownBody.length < body.length) lines.push(`[description cut after ${n(shownBody.length)} of ${n(body.length)} characters; the rest: ${pr.url}]`);

  let filesRoom = room - shownBody.length;
  let shownFiles = 0;
  while (shownFiles < fileLines.length && (filesRoom -= fileLines[shownFiles].length + 1) >= 0) shownFiles++;
  lines.push(`Changed files (${n(fileTotal)}):`, ...fileLines.slice(0, shownFiles));
  if (fileTotal > shownFiles) lines.push(`  +${n(fileTotal - shownFiles)} more files: list them at ${pr.url}/files`);
  out.outcome = 'ok';
  return toolText(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function handlePullRequestTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  const schema = SCHEMAS.get(name);
  if (!fileToolsEnabled() || !schema) return null;
  const started = Date.now();
  const out = { outcome: 'error' };
  const invalid = validateArgs(schema, args);
  let result: ToolResult;
  if (invalid) {
    out.outcome = 'invalid';
    result = toolError(`${name}: ${invalid}`);
  } else {
    try {
      result = await (name === 'get_pull_request' ? pullRequest : commitPullRequests)(args, ctx, signal, out);
    } catch (err) {
      if (err instanceof GitHubError) {
        out.outcome = err.code;
        result = toolError(pullRequestErrorText(err, name));
      } else if (signal?.aborted) {
        result = toolError(`${name}: cancelled by the client.`);
      } else {
        const code = (err as NodeJS.ErrnoException).code;
        result = toolError(`${name} failed${code ? ` (${code})` : `: ${err instanceof Error ? err.message : String(err)}`}.`);
      }
    }
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  if (!result.isError) out.outcome = 'ok';
  else if (out.outcome === 'ok') out.outcome = 'error';
  callCounters[name as keyof typeof callCounters].inc({ outcome: out.outcome });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
