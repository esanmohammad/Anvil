/**
 * Merge poller, in the cluster primary with
 * CODE_SEARCH_FRESH_CLONES=1 and CODE_SEARCH_MERGE_POLL_SECONDS set. Per org,
 * every interval: list the org's repos with their default-branch commit (one
 * GraphQL page per 100 repos), and for each clone whose HEAD differs, under the
 * repo's lock and only if HEAD is still what was compared (compare-and-swap),
 * build the new version (clone-versions.ts), switch the link, re-index that
 * repo with Zoekt and wait until grep serves the new commit; then mark the
 * semantic index dirty (scheduler.ts). It acts only on repos it sees listed:
 * created, deleted and renamed repos are the 2-hour sync's.
 */

import { readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubClient } from '../github/client.js';
import type { GitHubCredentials } from '../github/credentials.js';
import { gitEnv, runNice, runTimed, type RunFn } from '../git-exec.js';
import { Counter, Histogram, registry } from '../observability/metrics.js';
import { ConcurrencyGate, ZoektClient, folderFromSource } from '../zoekt/index.js';
import { decodeListResponse, encodeListRequest } from '../zoekt/proto.js';
import {
  FRESH_LIMITS, cleanLeftovers, gcVersions, readHead, readOrigin, removeOwnLocks, tryLock, updateClone, validFolder, type UpdateSpec,
} from './clone-versions.js';
import { ListingError, listingPage, type RateLimitInfo, type RepoNode } from './github-graphql.js';

let metricsOf: { cycles: Counter; swaps: Counter; visible: Histogram } | null = null;

/** The poller's metrics, registered on first use so a server without a poller renders none of them. */
export function pollerMetrics(): { cycles: Counter; swaps: Counter; visible: Histogram } {
  return metricsOf ??= {
    cycles: registry.register(new Counter('poller_cycles_total', 'Merge poller cycles by org and outcome.')),
    swaps: registry.register(new Counter('poller_swaps_total', 'Clone updates by the merge poller, by outcome.')),
    visible: registry.register(new Histogram('poller_visible_seconds', 'Seconds from a merge (pushedAt) to grep serving it.', [5, 10, 30, 60, 120, 300, 600, 1200, 3600])),
  };
}

/** The poller's metrics as /metrics text: in a cluster the poller runs in the primary and the workers serve /metrics. */
export function pollerMetricsText(): string[] {
  const m = pollerMetrics();
  return [m.cycles.render(), m.swaps.render(), m.visible.render()];
}

/** A metric a worker serves as the primary rendered it. */
class MirroredMetric extends Counter {
  text = '';
  override render(): string { return this.text; }
}
const mirrored = new Map<string, MirroredMetric>();

/** Cluster worker: serve the primary's poller metrics (pollerMetricsText) on this worker's /metrics. */
export function mirrorPollerMetrics(texts: string[]): void {
  for (const text of texts) {
    const help = /^# HELP (\S+) (.*)$/m.exec(text);
    if (!help) continue;
    let m = mirrored.get(help[1]);
    if (!m) {
      m = registry.register(new MirroredMetric(help[1], help[2]));
      mirrored.set(help[1], m);
    }
    m.text = text;
  }
}

export interface ZoektSettings {
  /** CODE_SEARCH_ZOEKT_INDEX_DIR (holds repos.tsv). */
  indexDir: string;
  /** CODE_SEARCH_ZOEKT_ADDR of the main web server. */
  addr: string;
  /** -file_limit. */
  fileLimit: number;
  /** zoekt-git-index. */
  bin: string;
}

export interface PollerOptions {
  root: string;
  orgs: string[];
  intervalS: number;
  client: Pick<GitHubClient, 'graphql'>;
  creds: Pick<GitHubCredentials, 'tokenFor' | 'invalidate'>;
  /** Fetches go to ${serverUrl}/${owner}/${repo}.git; the auth header only to https. */
  serverUrl: string;
  /** Null: Zoekt is off (no grep index to refresh). */
  zoekt: ZoektSettings | null;
  /** An index run is going: no version is deleted. */
  isIndexing: () => boolean;
  /** A clone changed: the semantic index is dirty. */
  onSwap: () => void;
  run?: RunFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** The web server's repos (default: its List RPC). */
  listZoekt?: () => Promise<Array<{ name: string; source: string; commit: string }>>;
  hooks?: UpdateSpec['hooks'] & { afterSwap?: (folder: string) => Promise<void> | void };
}

export type CycleOutcome = 'ok' | 'partial' | 'paused' | 'rate_limited' | 'secondary_rate_limited' | 'org_not_found' | 'budget' | 'failed';

export interface CycleResult {
  outcome: CycleOutcome;
  /** Wait before this org's next cycle. */
  delayMs: number;
  pages: number;
  /** Per node outcome counts (skipped reasons, pending_sync, same, queued). */
  counts: Record<string, number>;
  swapped: string[];
  error?: string;
}

interface OrgState {
  failures: number;
  nextAt: number;
  pausedUntil: number;
  windowResetAt: number;
  /** Points the poller spent in the current window. */
  windowCost: number;
  lastListingCost: number;
  rate: RateLimitInfo | null;
  lastOkAt: string | null;
  lastHourLogAt: number;
  notFoundWarnAt: number;
}

interface Job { folder: string; oid: string; branch: string; expectedHead: string; pushedAt: string | null; seenAt: number; nameWithOwner: string; zoektOnly: boolean }

const iso = (ms: number): string => new Date(ms).toISOString();
const secs = (ms: number): string => (ms / 1000).toFixed(1);
const GIT_HOME = join(tmpdir(), 'code-search-git-home');

export class MergePoller {
  private readonly o: Required<Omit<PollerOptions, 'hooks' | 'listZoekt'>> & Pick<PollerOptions, 'hooks' | 'listZoekt'>;
  private readonly orgState = new Map<string, OrgState>();
  private readonly fetchGate: ConcurrencyGate;
  private readonly zoektGate: ConcurrencyGate;
  private zoektClient: ZoektClient | null = null;
  private stopped = true;
  private timers = new Set<NodeJS.Timeout>();
  private lastGcAt = 0;
  queued = 0;
  lastSwapAt: string | null = null;
  versionsOnDisk = 0;

  constructor(opts: PollerOptions) {
    this.o = {
      run: runNice,
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.error(line),
      ...opts,
    } as MergePoller['o'];
    this.fetchGate = new ConcurrencyGate(FRESH_LIMITS.fetchConcurrency, 100_000);
    this.zoektGate = new ConcurrencyGate(FRESH_LIMITS.zoektConcurrency, 100_000);
    for (const org of opts.orgs) this.state(org);
  }

  private state(org: string): OrgState {
    let s = this.orgState.get(org);
    if (!s) {
      s = { failures: 0, nextAt: 0, pausedUntil: 0, windowResetAt: 0, windowCost: 0, lastListingCost: 0, rate: null, lastOkAt: null, lastHourLogAt: 0, notFoundWarnAt: 0 };
      this.orgState.set(org, s);
    }
    return s;
  }

  /** Start-up: the poller's own locks and tmp-* versions of unlocked repos are left-overs of a dead process. */
  async startup(): Promise<void> {
    const locks = await removeOwnLocks(this.o.root, 'poller');
    const left = await cleanLeftovers(this.o.root);
    if (locks || left) this.o.log(`[poller] start-up: removed ${locks} lock(s) and ${left} unfinished update(s) a previous run left`);
  }

  /** Runs each org's cycle every interval (or its back-off) until stop(). */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.startup();
    this.o.log(`[poller] polling ${this.o.orgs.join(', ')} every ${this.o.intervalS} s`);
    for (const org of this.o.orgs) this.loop(org, 0);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private loop(org: string, delayMs: number): void {
    if (this.stopped) return;
    this.state(org).nextAt = this.o.now() + delayMs;
    const t = setTimeout(async () => {
      this.timers.delete(t);
      let next = this.o.intervalS * 1000;
      try { next = (await this.cycle(org)).delayMs; } catch (e) { this.o.log(`[poller] ${org}: cycle failed: ${(e as Error).message}`); }
      try { await this.gc(); } catch (e) { this.o.log(`[poller] gc failed: ${(e as Error).message}`); }
      this.loop(org, next);
    }, delayMs);
    t.unref?.();
    this.timers.add(t);
  }

  /** Garbage collection, at most once per gcEveryMs. */
  async gc(force = false): Promise<void> {
    if (!force && this.o.now() - this.lastGcAt < FRESH_LIMITS.gcEveryMs) return;
    this.lastGcAt = this.o.now();
    const r = await gcVersions(this.o.root, { now: this.o.now, indexing: this.o.isIndexing, log: this.o.log });
    this.versionsOnDisk = r.versionsOnDisk;
  }

  /** `/admin/api/status` freshness block. */
  status(): Record<string, unknown> {
    const orgs: Record<string, unknown> = {};
    for (const [org, s] of this.orgState) {
      orgs[org] = {
        lastOkAt: s.lastOkAt, failures: s.failures, nextAt: s.nextAt ? iso(s.nextAt) : null,
        pointsUsed: s.windowCost, limit: s.rate?.limit ?? null, remaining: s.rate?.remaining ?? null,
      };
    }
    return { enabled: true, intervalS: this.o.intervalS, orgs, queued: this.queued, lastSwapAt: this.lastSwapAt, versionsOnDisk: this.versionsOnDisk };
  }

  private backoff(k: number): number {
    return Math.min(FRESH_LIMITS.backoffBaseMs * 2 ** (k - 1), FRESH_LIMITS.backoffMaxMs);
  }

  /** Clones under the root by lower-case origin slug: folder and HEAD. */
  private async clones(): Promise<Map<string, { folder: string; head: string }>> {
    const map = new Map<string, { folder: string; head: string }>();
    for (const folder of await readdir(this.o.root).catch(() => [] as string[])) {
      if (!validFolder(folder)) continue;
      const dir = join(this.o.root, folder);
      const origin = await readOrigin(dir);
      const head = await readHead(dir);
      if (!origin || !head) continue;
      map.set(`${origin.org}/${origin.repo}`.toLowerCase(), { folder, head: head.commit });
    }
    return map;
  }

  private async zoektIds(): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    if (!this.o.zoekt) return ids;
    let text = '';
    try { text = await readFile(join(this.o.zoekt.indexDir, 'repos.tsv'), 'utf-8'); } catch { return ids; }
    for (const line of text.split('\n')) {
      const [folder, id] = line.split('\t');
      if (folder && id && /^\d+$/.test(id)) ids.set(folder, id);
    }
    return ids;
  }

  private async listZoekt(): Promise<Map<string, string> | null> {
    if (!this.o.zoekt) return null;
    try {
      let repos: Array<{ name: string; source: string; commit: string }>;
      if (this.o.listZoekt) repos = await this.o.listZoekt();
      else {
        this.zoektClient ??= new ZoektClient(this.o.zoekt.addr);
        repos = decodeListResponse(await this.zoektClient.list(encodeListRequest(), { deadline: Date.now() + 5_000, timeoutMs: 5_000 })).repos;
      }
      const map = new Map<string, string>();
      for (const r of repos) {
        const linked = /\/\.versions\/([^/]+)\/[^/]+\/?$/.exec(r.source)?.[1];
        map.set(linked ?? folderFromSource(r.source, r.name), r.commit);
      }
      return map;
    } catch { return null; }
  }

  private account(st: OrgState, rate: RateLimitInfo): void {
    if (rate.resetAt !== st.windowResetAt) { st.windowResetAt = rate.resetAt; st.windowCost = 0; }
    st.windowCost += rate.cost;
    st.rate = rate;
  }

  /** One cycle for one org. */
  async cycle(org: string): Promise<CycleResult> {
    const st = this.state(org);
    const now = this.o.now;
    const base = this.o.intervalS * 1000;
    const counts: Record<string, number> = {};
    const count = (k: string): void => { counts[k] = (counts[k] ?? 0) + 1; };
    if (now() < st.pausedUntil) {
      pollerMetrics().cycles.inc({ org, outcome: 'paused' });
      return { outcome: 'paused', delayMs: st.pausedUntil - now(), pages: 0, counts, swapped: [] };
    }

    // 1. List.
    const nodes: Array<{ node: RepoNode; seenAt: number }> = [];
    let err: ListingError | null = null;
    let after: string | null = null;
    let pages = 0;
    let listingCost = 0;
    let complete = false;
    let sharePause = false;
    for (;;) {
      let page;
      try {
        page = await listingPage(this.o.client, org, after);
      } catch (e) {
        err = e instanceof ListingError ? e : new ListingError('network', (e as Error).message);
        if (err.rate) this.account(st, err.rate);
        break;
      }
      const seenAt = now();
      pages++;
      if (page.rate) { this.account(st, page.rate); listingCost += page.rate.cost; }
      for (const node of page.nodes) nodes.push({ node, seenAt });
      if (!page.hasNextPage || !page.endCursor) { complete = true; break; }
      if (pages >= FRESH_LIMITS.maxPages) break;
      if (st.rate && st.windowCost >= FRESH_LIMITS.pollerShareOfLimit * st.rate.limit) { sharePause = true; break; }
      after = page.endCursor;
      await this.o.sleep(FRESH_LIMITS.pageGapMs);
    }
    if (complete) st.lastListingCost = listingCost;

    // 2. Compare with the clones (nodes of the pages that succeeded are used).
    const jobs: Job[] = [];
    if (nodes.length) {
      const clones = await this.clones();
      const ids = await this.zoektIds();
      const listed = await this.listZoekt();
      for (const { node, seenAt } of nodes) {
        const oid = node.defaultBranchRef?.target?.oid;
        if (node.isArchived) { count('skipped_archived'); continue; }
        if (node.isEmpty) { count('skipped_empty'); continue; }
        if (!node.defaultBranchRef || !oid || !/^[0-9a-f]{40}$/.test(oid)) { count('skipped_no_default_branch'); continue; }
        const clone = clones.get(node.nameWithOwner.toLowerCase());
        if (!clone) { count('pending_sync'); continue; }
        const job: Job = { folder: clone.folder, oid, branch: node.defaultBranchRef.name, expectedHead: clone.head, pushedAt: node.pushedAt, seenAt, nameWithOwner: node.nameWithOwner, zoektOnly: false };
        if (clone.head === oid) {
          // Swapped but not re-indexed (a restart between the two): index again.
          const v = listed?.get(clone.folder);
          if (listed && ids.has(clone.folder) && v !== undefined && v !== oid) { jobs.push({ ...job, zoektOnly: true }); count('reindex'); } else count('same');
          continue;
        }
        jobs.push(job);
        count('queued');
      }
    }

    // 3. Updates, at most maxSwapsPerCycle.
    const todo = jobs.slice(0, FRESH_LIMITS.maxSwapsPerCycle);
    this.queued += todo.length;
    const swapped: string[] = [];
    await Promise.all(todo.map((job) => this.fetchGate.run(async () => {
      try { if (await this.swap(org, job)) swapped.push(job.folder); } finally { this.queued--; }
    })));

    // 4. When to run again.
    let outcome: CycleOutcome;
    let delay = base;
    if (err) {
      const reset = (err.resetAt ?? st.rate?.resetAt ?? now() + base) + 5_000;
      switch (err.code) {
        case 'org_not_found':
          outcome = 'org_not_found';
          if (now() - st.notFoundWarnAt >= 3_600_000) {
            st.notFoundWarnAt = now();
            this.o.log(`[poller] WARN: ${org}: ${err.message}; skipped`);
          }
          break;
        case 'rate_limited':
          outcome = 'rate_limited';
          st.pausedUntil = reset;
          delay = reset - now();
          break;
        case 'budget':
          outcome = 'budget';
          st.pausedUntil = reset;
          delay = reset - now();
          break;
        case 'secondary_rate_limited':
          outcome = 'secondary_rate_limited';
          st.failures++;
          delay = (err.retryAfterS ?? 60) * 1000 + this.backoff(st.failures);
          break;
        default:
          outcome = 'failed';
          st.failures++;
          delay = this.backoff(st.failures);
      }
      if (outcome !== 'rate_limited' && outcome !== 'budget') this.o.log(`[poller] ${org}: listing failed after ${pages} page(s) (${err.code}): ${err.message}; next try in ${Math.round(delay / 1000)} s`);
    } else {
      outcome = complete ? 'ok' : 'partial';
      st.failures = 0;
      st.lastOkAt = iso(now());
    }
    // Budget, from the latest rateLimit.
    const r = st.rate;
    if (r && r.limit > 0 && outcome !== 'rate_limited' && outcome !== 'budget') {
      const ratio = r.remaining / r.limit;
      const pauseTo = r.resetAt + 5_000;
      if (sharePause || st.windowCost >= FRESH_LIMITS.pollerShareOfLimit * r.limit || ratio < 0.10 || r.remaining < 3 * st.lastListingCost) {
        st.pausedUntil = pauseTo;
        delay = Math.max(delay, pauseTo - now());
        if (outcome === 'ok' || outcome === 'partial') outcome = 'paused';
      } else if (!err) {
        if (ratio < 0.25) delay = base * 4;
        else if (ratio < 0.5) delay = base * 2;
      }
    }
    if (r && now() - st.lastHourLogAt >= 3_600_000) {
      st.lastHourLogAt = now();
      this.o.log(`[poller] ${org} graphql: ${r.used} of ${r.limit} points this window (${(100 * r.used / r.limit).toFixed(1)}%), poller ${st.windowCost}`);
    }
    pollerMetrics().cycles.inc({ org, outcome });
    return { outcome, delayMs: Math.max(0, delay), pages, counts, swapped, ...(err ? { error: err.message } : {}) };
  }

  /** One repo: lock, compare-and-swap, update, Zoekt, wait until served; true when the clone moved. */
  private async swap(org: string, job: Job): Promise<boolean> {
    const { root } = this.o;
    const now = this.o.now;
    const lock = await tryLock(root, job.folder, 'poller', now);
    if (!lock) { pollerMetrics().swaps.inc({ outcome: 'locked' }); return false; }
    let token: string | null = null;
    try {
      const head = (await readHead(join(root, job.folder)))?.commit ?? '';
      if (head !== job.expectedHead) { pollerMetrics().swaps.inc({ outcome: 'cas_skip' }); return false; }
      let fetchMs = 0;
      let copyMs = 0;
      let moved = false;
      if (!job.zoektOnly) {
        if (this.o.serverUrl.startsWith('https:')) token = (await this.o.creds.tokenFor(org))?.token ?? null;
        const env = gitEnv({ home: GIT_HOME, serverUrl: this.o.serverUrl, token });
        const r = await updateClone({
          root, folder: job.folder, oid: job.oid, branch: job.branch, env, token, run: this.o.run, now,
          lock, deadline: now() + Math.floor(FRESH_LIMITS.lockStaleMs * 2 / 3),
          fetchUrl: `${this.o.serverUrl}/${job.nameWithOwner}.git`, hooks: this.o.hooks,
        });
        fetchMs = r.fetchMs;
        copyMs = r.copyMs;
        moved = r.outcome === 'advanced';
        if (moved) await this.o.hooks?.afterSwap?.(job.folder);
      }
      const t0 = now();
      let visibleAt: number | null = this.o.zoekt ? null : now();
      if (this.o.zoekt) {
        const id = (await this.zoektIds()).get(job.folder);
        if (id) {
          const ok = await this.zoektGate.run(() => this.indexZoekt(job.folder, id));
          if (ok) visibleAt = await this.waitVisible(job.folder, job.oid);
        }
      }
      const zoektMs = now() - t0;
      if (moved || job.zoektOnly) this.o.onSwap();
      this.lastSwapAt = iso(now());
      pollerMetrics().swaps.inc({ outcome: job.zoektOnly ? 'reindexed' : moved ? 'swapped' : 'same' });
      const pushed = job.pushedAt ? Date.parse(job.pushedAt) : NaN;
      if (visibleAt !== null && !Number.isNaN(pushed)) pollerMetrics().visible.observe(Math.max(0, (visibleAt - pushed) / 1000));
      this.o.log(`[poller] ${job.folder} ${job.expectedHead.slice(0, 12) || 'none'} -> ${job.oid.slice(0, 12)} pushed ${job.pushedAt ?? '-'} seen ${iso(job.seenAt)} visible ${visibleAt !== null ? iso(visibleAt) : 'not yet'} (fetch ${secs(fetchMs)}, copy ${secs(copyMs)}, zoekt ${secs(zoektMs)})${job.zoektOnly ? ' [re-index]' : ''}`);
      return moved;
    } catch (e) {
      pollerMetrics().swaps.inc({ outcome: 'failed' });
      this.o.log(`[poller] WARN: updating ${job.folder} to ${job.oid.slice(0, 12)} failed: ${(e as Error).message}; retried next cycle`);
      return false;
    } finally {
      await lock.release().catch(() => {});
    }
  }

  /** zoekt-git-index for one repo with the entrypoint's flags, on the link path (under the repo lock). */
  private async indexZoekt(folder: string, id: string): Promise<boolean> {
    const z = this.o.zoekt!;
    const branch = (await readHead(join(this.o.root, folder)))?.branch;
    const env = gitEnv({ home: GIT_HOME, serverUrl: this.o.serverUrl, token: null });
    const r = await runTimed(this.o.run, z.bin, [
      '-allow_missing_branches', '-index', z.indexDir, '-max_trigram_count', '20000', '-file_limit', String(z.fileLimit),
      '-branches', branch ? `refs/heads/${branch}` : 'HEAD', '-tenant_id', '1', '-repo_id', id, '-shard_prefix_override', `1_${id}`,
      join(this.o.root, folder),
    ], env, FRESH_LIMITS.zoektTimeoutMs);
    if (r.code === 0) return true;
    this.o.log(`[poller] WARN: zoekt-git-index ${r.timedOut ? `timed out after ${FRESH_LIMITS.zoektTimeoutMs / 1000} s` : `failed (status ${r.code})`} for ${folder}: ${r.stderr.trim().split('\n').slice(-5).join(' ')}`);
    for (const n of await readdir(z.indexDir).catch(() => [] as string[])) {
      if (n.startsWith(`1_${id}_v`) && n.endsWith('.tmp')) await rm(join(z.indexDir, n), { force: true }).catch(() => {});
    }
    return false;
  }

  /** When the web server lists `folder` at `oid` (polled), or null after zoektListedWaitMs. */
  private async waitVisible(folder: string, oid: string): Promise<number | null> {
    const until = Date.now() + FRESH_LIMITS.zoektListedWaitMs;
    for (;;) {
      if ((await this.listZoekt())?.get(folder) === oid) return this.o.now();
      if (Date.now() >= until) return null;
      await new Promise((r) => setTimeout(r, FRESH_LIMITS.zoektListPollMs));
    }
  }
}

