/**
 * Side index: per-repo quarantine. A repo whose rows
 * fail the pre-publish check is left out of the publish and stays at its last
 * published rows and commit; every other repo publishes. Too many failing
 * repos, or a failure no repo owns, keeps the all-or-nothing rule.
 */

import type { KnowledgeConfig } from '../config.js';
import { getBlobStore } from '../storage/resolve.js';
import { readSideManifest, sideIndexOn } from './manifest.js';
import type { QuarantinedRepo, SideManifest } from './manifest.js';

/** A run may newly quarantine at most max(QUARANTINE_MIN_REPOS, QUARANTINE_MAX_SHARE
 *  × repos it changes); more newly failing repos is a systemic failure. Repos
 *  already quarantined that fail again do not count. */
export const QUARANTINE_MIN_REPOS = 5;
export const QUARANTINE_MAX_SHARE = 0.02;

/** The most repos one run of `changedRepos` may quarantine. */
export function quarantineCap(changedRepos: number): number {
  return Math.max(QUARANTINE_MIN_REPOS, Math.floor(changedRepos * QUARANTINE_MAX_SHARE));
}

/** The quarantine after a run in which `failed` (repo → reason) failed: those
 *  repos are added or counted again; every other repo of `g.quarantine` is
 *  released (it verified, or no longer differs from its published state). */
export function nextQuarantine(
  g: SideManifest,
  failed: Map<string, string>,
  now: Date,
): { quarantine: Record<string, QuarantinedRepo>; added: string[]; released: string[] } {
  const prev = g.quarantine ?? {};
  const at = now.toISOString();
  const quarantine: Record<string, QuarantinedRepo> = {};
  const added: string[] = [];
  for (const [repo, reason] of failed) {
    const p = prev[repo];
    if (!p) added.push(repo);
    quarantine[repo] = p
      ? { ...p, lastFailedAt: at, failures: p.failures + 1, reason }
      : { firstFailedAt: at, lastFailedAt: at, failures: 1, lastGoodCommit: Object.hasOwn(g.commits, repo) ? g.commits[repo] : null, reason };
  }
  return { quarantine, added, released: Object.keys(prev).filter((r) => !failed.has(r)) };
}

/** `m` with `quarantine` set, the field left out when empty. */
export function withQuarantine(m: SideManifest, quarantine: Record<string, QuarantinedRepo>): SideManifest {
  const { quarantine: _old, ...rest } = m;
  return Object.keys(quarantine).length > 0 ? { ...rest, quarantine } : rest;
}

/** One quarantined repo as status reports it. */
export interface QuarantineStatus extends QuarantinedRepo {
  repo: string;
  /** Stale since (= firstFailedAt). */
  since: string;
  staleForSeconds: number;
}

/** The quarantined repos of `m`, longest stale first. */
export function quarantineStatus(m: SideManifest | null, now: Date = new Date()): QuarantineStatus[] {
  return Object.entries(m?.quarantine ?? {})
    .map(([repo, q]) => ({
      repo,
      ...q,
      since: q.firstFailedAt,
      staleForSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(q.firstFailedAt)) / 1000)),
    }))
    .sort((a, b) => b.staleForSeconds - a.staleForSeconds || a.repo.localeCompare(b.repo));
}

/** The quarantined repos of `project` (empty with the flag off or no
 *  manifest): for the server's metric and search notes. */
export async function sideQuarantine(project: string, config?: KnowledgeConfig, now: Date = new Date()): Promise<QuarantineStatus[]> {
  if (!sideIndexOn()) return [];
  return quarantineStatus(await readSideManifest(getBlobStore(project, config)), now);
}
