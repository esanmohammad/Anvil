/**
 * How the status records index runs (ctx.indexing, served by /status,
 * /admin/api/status and the index_status tool).
 *
 * New fields, JSON shape (there is no `history` any more):
 *   failures:    [{ at, message, durationMs }]            last 20 failed runs, newest last;
 *                                                        successes never push them out
 *   updates:     [{ at, label, kind, changedRepos,        last 20 successful runs that changed the
 *                   rowsWritten, rowsDeleted, durationMs }]  index; kind = 'side run' | 'full run' | 'fold-in (<reason>)'
 *   lastChecked: { at, noChangeRunsSinceLastUpdate }      every successful run sets `at`; a run that
 *                                                        changed nothing only bumps the counter, a
 *                                                        changing run resets it to 0
 *
 * "Changed" comes from the summary line the indexer logs at the end of every
 * embed (knowledge-core logRunSummary): rows written > 0, rows deleted > 0, or
 * a fold-in. A success without that line is the indexer's "all repos up to
 * date" early exit, so it counts as no change.
 */

export interface IndexFailure {
  at: string;
  message: string;
  durationMs: number;
}

export interface IndexUpdate {
  at: string;
  label: string;
  kind: string;
  changedRepos: number;
  rowsWritten: number;
  rowsDeleted: number;
  durationMs: number;
}

export interface IndexingState {
  status: 'idle' | 'indexing' | 'error';
  phase: string | null;       // current phase: profiling, chunking, embedding, etc.
  message: string | null;     // latest progress message
  percent: number;            // 0-100
  startedAt: number | null;   // epoch ms when current indexing started
  error: string | null;       // last error message
  lastSuccess: string | null; // ISO timestamp of last successful index (changed or not)
  lastDurationMs: number;     // duration of last successful index
  failures: IndexFailure[];   // last 20 failed runs
  updates: IndexUpdate[];     // last 20 successful runs that changed the index
  lastChecked: { at: string | null; noChangeRunsSinceLastUpdate: number };
}

export const MAX_FAILURES = 20;
export const MAX_UPDATES = 20;

export function newIndexingState(): IndexingState {
  return {
    status: 'idle',
    phase: null,
    message: null,
    percent: 0,
    startedAt: null,
    error: null,
    lastSuccess: null,
    lastDurationMs: 0,
    failures: [],
    updates: [],
    lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
  };
}

export interface RunSummary {
  changedRepos: number;
  rowsWritten: number;
  rowsDeleted: number;
  kind: string;
  /** Repos the side run set aside (quarantined) this run; the summary line ends '; quarantined N'. */
  quarantined: number;
}

const SUMMARY = /^index run .+?: [\d.,]+s; changed repos (\d+); rows written (\d+), deleted (\d+); optimize (?:yes|no); rewrote [\d.]+ GB; generation bumps \d+(?:; (.+))?$/;

/** The indexer's end-of-run summary line, or null for any other progress line. */
export function parseRunSummary(line: string): RunSummary | null {
  const m = SUMMARY.exec(line);
  if (!m) return null;
  const q = /^(.*?); quarantined (\d+)$/.exec(m[4] ?? '');
  return { changedRepos: +m[1], rowsWritten: +m[2], rowsDeleted: +m[3], kind: q ? q[1] : (m[4] ?? 'full run'), quarantined: q ? +q[2] : 0 };
}

function lastN<T>(items: T[], entry: T, max: number): T[] {
  items.push(entry);
  return items.length > max ? items.slice(-max) : items;
}

/** A run finished without error. `summary`: the last summary line it logged, if any. */
/** A repo the side index holds at its last good commit, as the status shows it. */
export interface QuarantinedEntry { repo: string; reason: string; failures: number; lastGoodCommit: string | null }

const MAX_LISTED = 10;

/** The failure message of a run that set repos aside: each repo with its reason (at most MAX_LISTED, then a count). */
export function quarantineMessage(count: number, repos: QuarantinedEntry[] | null): string {
  const head = `${count} repo(s) set aside (quarantined): failed verification, served at their last good commit`;
  if (!repos?.length) return `${head}; see sideIndex.quarantine`;
  const listed = repos.slice(0, MAX_LISTED).map((q) =>
    `${q.repo} (${q.failures > 1 ? `failure ${q.failures}` : 'new'}; at ${q.lastGoodCommit ? q.lastGoodCommit.slice(0, 12) : 'no published commit'}): ${q.reason}`);
  const more = repos.length > MAX_LISTED ? `; +${repos.length - MAX_LISTED} more in sideIndex.quarantine` : '';
  return `${head}: ${listed.join('; ')}${more}`;
}

export function recordRunSuccess(
  state: IndexingState,
  summary: RunSummary | null,
  run: { label: string; durationMs: number; at?: string; quarantined?: QuarantinedEntry[] | null },
): void {
  const at = run.at ?? new Date().toISOString();
  state.lastChecked.at = at;
  if (summary && summary.quarantined > 0) {
    recordRunFailure(state, quarantineMessage(summary.quarantined, run.quarantined ?? null), run.durationMs, at);
  }
  const changed = !!summary && (summary.rowsWritten > 0 || summary.rowsDeleted > 0 || summary.kind.startsWith('fold-in'));
  if (!summary || !changed) {
    state.lastChecked.noChangeRunsSinceLastUpdate++;
    return;
  }
  state.lastChecked.noChangeRunsSinceLastUpdate = 0;
  state.updates = lastN(state.updates, {
    at, label: run.label, kind: summary.kind, changedRepos: summary.changedRepos,
    rowsWritten: summary.rowsWritten, rowsDeleted: summary.rowsDeleted, durationMs: run.durationMs,
  }, MAX_UPDATES);
}

export function recordRunFailure(state: IndexingState, message: string, durationMs: number, at?: string): void {
  state.failures = lastN(state.failures, { at: at ?? new Date().toISOString(), message, durationMs }, MAX_FAILURES);
}
