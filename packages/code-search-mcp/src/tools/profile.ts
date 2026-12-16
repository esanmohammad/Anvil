/**
 * Profile tools — repo profiles, repo listing.
 */

import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ServerContext } from '../server.js';
import { loadProfile, loadProfilesByRepo, isLlmAvailable, discoverRepos, type RepoProfile } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { repoIdentity, repoLink, type RepoIdentity } from '../repo-identity.js';
import { fileToolsEnabled, sourcesRoot } from './files.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Why a repo has no profile: profiles come from indexing, and only with an LLM. */
export function missingProfileText(repo: string): string {
  return isLlmAvailable()
    ? `No profile for "${repo}" yet. Profiles are generated during indexing, so it appears after the next index run (or find the name with list_repos and a query).`
    : `No profile for "${repo}": repo profiles are generated during indexing only when an LLM is configured, and LLM mode is "none".`;
}

/** Repos per list_repos page: about 7k tokens with descriptions, well under an
 *  agent's tool-result limit (the whole org-scale list is ~124k tokens). */
const LIST_PAGE = 100;

/** One page of `items` (already in the order to show), narrowed to those whose
 *  text contains every word of `query` (case-insensitive), with how to get the next page. */
function repoPage(
  items: Array<{ line: string; text: string }>,
  args: Record<string, unknown>,
  title: string,
  note?: string,
): ToolResult {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const limit = (args.limit as number | undefined) ?? LIST_PAGE;
  const offset = (args.offset as number | undefined) ?? 0;
  const matched = words.length > 0
    ? items.filter((it) => { const t = it.text.toLowerCase(); return words.every((w) => t.includes(w)); })
    : items;
  if (words.length > 0 && matched.length === 0) {
    return toolText(`No indexed repo matches "${query}" (${items.length} repos). Try fewer or other words.`);
  }
  if (offset > 0 && offset >= matched.length) {
    return toolText(`No repos at offset ${offset}: there are ${matched.length}${words.length > 0 ? ` matching "${query}"` : ''}.`);
  }
  const page = matched.slice(offset, offset + limit);
  const end = offset + page.length;
  const whole = page.length === matched.length;
  const range = `${offset + 1}–${end}`;
  const header = words.length > 0
    ? `# ${title} matching "${query}": ${matched.length} of ${items.length}${whole ? '' : `, showing ${range}`}${note ? ` (${note})` : ''}`
    : whole
      ? `# ${title} (${matched.length}${note ? `, ${note}` : ''})`
      : `# ${title}: ${range} of ${matched.length}${note ? ` (${note})` : ''}`;
  const next = end < matched.length
    ? `\n\nMore: call again with offset=${end}${words.length > 0 ? ' and the same query' : ''}, or narrow with query (words matched against name, role, domain and description).`
    : '';
  return { content: [{ type: 'text', text: `${header}\n\n${page.map((it) => it.line).join('\n')}${next}` }] };
}


const byName = (a: string, b: string): number => a.localeCompare(b, 'en');

interface RepoMetaEntry { full: string; pushedAt: string }
let metaCache: { path: string; mtimeMs: number; entries: Map<string, RepoMetaEntry> } | null = null;

/** The sync's `.repo-meta.tsv` (folder, owner/repo, pushedAt per line), cached by mtime; bad lines are skipped. */
async function readRepoMeta(root: string): Promise<Map<string, RepoMetaEntry>> {
  const path = join(root, '.repo-meta.tsv');
  let mtimeMs: number;
  try { mtimeMs = statSync(path).mtimeMs; } catch { return new Map(); }
  if (metaCache?.path === path && metaCache.mtimeMs === mtimeMs) return metaCache.entries;
  const entries = new Map<string, RepoMetaEntry>();
  try {
    for (const line of (await readFile(path, 'utf-8')).split('\n')) {
      const [folder, full, pushedAt] = line.replace(/\r$/, '').split('\t');
      if (!folder || !full || !pushedAt || pushedAt === 'null' || Number.isNaN(Date.parse(pushedAt))) continue;
      entries.set(folder, { full, pushedAt });
    }
  } catch { /* unreadable: no push times */ }
  metaCache = { path, mtimeMs, entries };
  return entries;
}

const commitTimes = new Map<string, string>();

/** Committer time (ISO) of HEAD, or null when git cannot say. Cached by (folder, commit) when the commit is known. */
function lastCommitTime(dir: string, commit: string | undefined): Promise<string | null> {
  const key = commit ? `${dir}\0${commit}` : null;
  const hit = key ? commitTimes.get(key) : undefined;
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    execFile('git', ['-c', 'safe.directory=*', '-C', dir, 'log', '-1', '--format=%cI', 'HEAD'], { timeout: 5000 }, (err, stdout) => {
      const iso = err ? '' : stdout.trim();
      if (!iso || Number.isNaN(Date.parse(iso))) return resolve(null);
      if (key) commitTimes.set(key, iso);
      resolve(iso);
    });
  });
}

/** `fn` over `items`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

interface RepoRow {
  folder: string;
  path?: string;
  language?: string;
  profile?: RepoProfile;
  id: RepoIdentity | null;
  pushedAt?: string;
  committedAt?: string;
}

/** The clones in the clone root, each with its profile, GitHub identity and push time. */
async function listRows(ctx: ServerContext, args: Record<string, unknown>): Promise<{ rows: RepoRow[]; profiled: number; fallback: number }> {
  const profiles = await loadProfilesByRepo(ctx.projectName, resolvedKnowledgeConfig());
  const root = sourcesRoot(ctx);
  const clones = root ? discoverRepos(root) : [];
  if (clones.length === 0) {
    return { rows: [...profiles].map(([folder, profile]) => ({ folder, profile, id: null })), profiled: profiles.size, fallback: 0 };
  }
  const meta = await readRepoMeta(root!);
  const rows: RepoRow[] = await Promise.all(clones.map(async (c) => ({
    folder: c.name,
    path: c.path,
    language: c.language,
    profile: profiles.get(c.name),
    id: await repoIdentity(dirname(c.path), c.name),
    pushedAt: meta.get(c.name)?.pushedAt,
  })));
  let fallback = 0;
  if (args.sort === 'pushed') {
    await mapLimit(rows.filter((r) => !r.pushedAt && r.id?.commit !== ''), 8, async (r) => {
      r.committedAt = (await lastCommitTime(r.path!, r.id?.commit)) ?? undefined;
    });
    fallback = rows.filter((r) => r.committedAt).length;
  }
  return { rows, profiled: profiles.size, fallback };
}

function rowSuffix(r: RepoRow): string {
  const parts: string[] = [];
  if (r.id) {
    parts.push(`${r.id.org}/${r.id.repo}`);
    if (r.id.defaultBranch) parts.push(`branch ${r.id.defaultBranch}`);
    if (r.id.commit) parts.push(`commit ${r.id.commit.slice(0, 7)}`);
  }
  if (r.pushedAt) parts.push(`pushed ${r.pushedAt}`);
  else if (r.committedAt) parts.push(`last commit ${r.committedAt}`);
  if (r.id) parts.push(repoLink(r.id));
  return parts.map((p) => ` · ${p}`).join('');
}

const PROFILE_TOOLS = [
    {
      name: 'list_repos',
      description: `List indexed repos with their role, domain and description, ${LIST_PAGE} per page in name order. Narrow with query; page with offset.`,
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Only repos whose name, role, domain or description contain every word (case-insensitive), e.g. "billing api"' },
          limit: { type: 'integer', minimum: 1, description: `Repos per page (default ${LIST_PAGE})` },
          offset: { type: 'integer', minimum: 0, description: 'Repos to skip: the next page starts at the offset the previous page names (default 0)' },
          sort: { type: 'string', enum: ['name', 'pushed'], description: 'name (default) or pushed: by last push to GitHub, as of the last sync' },
          direction: { type: 'string', enum: ['asc', 'desc'], description: 'asc or desc (default: asc for name, desc for pushed)' },
        },
      },
    },
    {
      name: 'get_repo_profile',
      description: 'Get the LLM-generated profile for a repo — role, domain, tech stack, exposed/consumed endpoints.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo: { type: 'string', minLength: 1, description: 'Repository name' },
        },
        required: ['repo'],
      },
    },
  ];

/** sort and direction are listed only with CODE_SEARCH_FILE_TOOLS on; arguments are always validated against the full schema. */
export function registerProfileTools() {
  if (fileToolsEnabled()) return PROFILE_TOOLS;
  return PROFILE_TOOLS.map((t) => {
    if (t.name !== 'list_repos') return t;
    const { sort: _s, direction: _d, ...properties } = t.inputSchema.properties as Record<string, unknown>;
    return { ...t, inputSchema: { ...t.inputSchema, properties } };
  });
}

export async function handleProfileTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  const schema = PROFILE_TOOLS.find((t) => t.name === name)?.inputSchema as InputSchema | undefined;
  if (!schema) return null;
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  try {
    if (name === 'list_repos') {
      const { rows, profiled, fallback } = await listRows(ctx, args);
      if (rows.length === 0) return toolText('No repos indexed yet.');

      const byPush = args.sort === 'pushed';
      const desc = args.direction === undefined ? byPush : args.direction === 'desc';
      const time = (r: RepoRow): number => Date.parse(r.pushedAt ?? r.committedAt ?? '');
      rows.sort((a, b) => {
        if (byPush) {
          const [ta, tb] = [time(a), time(b)];
          if (Number.isNaN(ta) !== Number.isNaN(tb)) return Number.isNaN(ta) ? 1 : -1;
          if (ta !== tb) return desc ? tb - ta : ta - tb;
          return byName(a.folder, b.folder);
        }
        return desc ? byName(b.folder, a.folder) : byName(a.folder, b.folder);
      });

      const notes: string[] = [];
      if (profiled === 0) notes.push('not yet profiled');
      if (args.sort !== undefined || args.direction !== undefined) {
        notes.push(byPush ? `by last push, ${desc ? 'newest' : 'oldest'} first` : `by name, ${desc ? 'descending' : 'ascending'}`);
      }
      if (fallback > 0) notes.push(`${fallback} repos have no push time from the last sync: sorted by their last commit time`);

      return repoPage(
        rows.map((r) => {
          const p = r.profile;
          const base = p ? `- **${r.folder}** — ${p.role} | ${p.domain} | ${p.description}` : `- **${r.folder}** (${r.language})`;
          const text = p ? `${r.folder} ${p.role} ${p.domain} ${p.description}` : `${r.folder} ${r.language}`;
          return { line: base + rowSuffix(r), text: r.id ? `${text} ${r.id.org}/${r.id.repo}` : text };
        }),
        args, profiled > 0 ? 'Indexed Repos' : 'Repos', notes.join(', ') || undefined,
      );
    }

    if (name === 'get_repo_profile') {
      const repo = args.repo as string;
      const profile = await loadProfile(ctx.projectName, repo, resolvedKnowledgeConfig());
      if (!profile) return toolText(missingProfileText(repo));

      const lines = [
        `# ${profile.name}`,
        '',
        `**Role:** ${profile.role}`,
        `**Domain:** ${profile.domain}`,
        `**Description:** ${profile.description}`,
        `**Technologies:** ${profile.technologies.join(', ')}`,
        `**Entry points:** ${profile.entryPoints.join(', ')}`,
        '',
      ];

      if (profile.exposes.length > 0) {
        lines.push('## Exposes');
        for (const e of profile.exposes) {
          lines.push(`- **${e.type}:** \`${e.identifier}\` — ${e.description}`);
        }
        lines.push('');
      }

      if (profile.consumes.length > 0) {
        lines.push('## Consumes');
        for (const c of profile.consumes) {
          lines.push(`- **${c.type}:** \`${c.identifier}\` — ${c.description}`);
        }
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return toolError(`Profile tool error: ${msg}`);
  }
}
