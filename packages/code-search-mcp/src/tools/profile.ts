/**
 * Profile tools — repo profiles, repo listing.
 */

import type { ServerContext } from '../server.js';
import { loadAllProfiles, loadProfile, isLlmAvailable } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { discoverRepos } from '@esankhan3/anvil-knowledge-core';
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

/** One page of `items` in name order, narrowed to those whose text contains
 *  every word of `query` (case-insensitive), with how to get the next page. */
function repoPage(
  items: Array<{ name: string; line: string; text: string }>,
  args: Record<string, unknown>,
  title: string,
  note?: string,
): ToolResult {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const limit = (args.limit as number | undefined) ?? LIST_PAGE;
  const offset = (args.offset as number | undefined) ?? 0;
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const matched = words.length > 0
    ? sorted.filter((it) => { const t = it.text.toLowerCase(); return words.every((w) => t.includes(w)); })
    : sorted;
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

export function registerProfileTools() {
  return [
    {
      name: 'list_repos',
      description: `List indexed repos with their role, domain and description, ${LIST_PAGE} per page in name order. Narrow with query; page with offset.`,
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Only repos whose name, role, domain or description contain every word (case-insensitive), e.g. "billing api"' },
          limit: { type: 'integer', minimum: 1, description: `Repos per page (default ${LIST_PAGE})` },
          offset: { type: 'integer', minimum: 0, description: 'Repos to skip: the next page starts at the offset the previous page names (default 0)' },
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
}

export async function handleProfileTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  const schema = registerProfileTools().find((t) => t.name === name)?.inputSchema as InputSchema | undefined;
  if (!schema) return null;
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  try {
    if (name === 'list_repos') {
      const profiles = await loadAllProfiles(ctx.projectName, resolvedKnowledgeConfig());
      if (profiles.length === 0) {
        // Fall back to discovering repos from directory
        if (ctx.directoryPath) {
          const repos = discoverRepos(ctx.directoryPath);
          return repoPage(
            repos.map((r) => ({ name: r.name, line: `- **${r.name}** (${r.language})`, text: `${r.name} ${r.language}` })),
            args, 'Repos', 'not yet profiled',
          );
        }
        return toolText('No repos indexed yet.');
      }

      return repoPage(
        profiles.map((p) => ({
          name: p.name,
          line: `- **${p.name}** — ${p.role} | ${p.domain} | ${p.description}`,
          text: `${p.name} ${p.role} ${p.domain} ${p.description}`,
        })),
        args, 'Indexed Repos',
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
