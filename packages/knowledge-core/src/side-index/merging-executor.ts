/**
 * Side index read path: one TableExecutor over the
 * two tables a manifest pins, `chunks@main.version` and
 * `chunks_side@side.version`. VectorStore and the retriever above it send the
 * same QuerySpecs as with one table; each spec runs on both tables at once
 * and the results are merged per kind:
 *
 *   vector            union, `_distance` ascending; ties main before side, then id
 *   fts/match/phrase  union, `_score` descending; ties as above. On the
 *                     default-analyzer columns, when the side has hits, the
 *                     rows of both are scored again with the statistics of
 *                     main plus side (bm25-merge.ts)
 *   scan              main rows, then side rows (a fold-in appends the side)
 *
 * then cut to the spec's limit. The merge works on the Arrow tables LanceDB
 * returns, so `run` (its rows) and `runArrow` (its IPC bytes, what the search
 * host sends) are the same result. A pinned version whose files are gone
 * (Lance "not found") is a SnapshotGoneError: the reader rebinds to the
 * current generation and searches again.
 */

import type { Table as ArrowTable } from 'apache-arrow';
import { SnapshotGoneError } from '../search-host/client.js';
import { arrowToIPC, type IndexInfo, type LocalExecutor, type QuerySpec, type TableExecutor } from '../table-executor.js';
import { BM25_COLUMNS, TableTextStats, dropColumn, rescore, type TextSpec } from './bm25-merge.js';

/** Side rows a text spec reads per row of its limit: rescoring can lift a
 *  side row its own scores ranked below the limit. */
const SIDE_OVERFETCH = 4;

export interface MergingExecutorOptions {
  /** The generation of the manifest the tables are pinned to (for errors). */
  generation: number;
  /** Main's vector index is IVF_PQ: its distances are approximate unless
   *  refined, so a vector spec without a refineFactor gets 1 on main. */
  refineMain?: boolean;
  /** Rows deleted from main since the last fold-in (the manifest's
   *  `main.deletedRows`): Lance still counts them in N. Used only if the
   *  table's stored-row count can't be read. */
  mainDeletedRows?: number;
}

export class MergingExecutor implements TableExecutor {
  /** BM25 statistics of the two pinned tables, read on first use. */
  private textStats?: { main: TableTextStats; side: TableTextStats };
  private rescoreWarned = false;

  constructor(
    private readonly main: LocalExecutor,
    private readonly side: LocalExecutor,
    private readonly opts: MergingExecutorOptions,
  ) {}

  /** The merged result as an Arrow table. */
  async runTable(spec: QuerySpec): Promise<ArrowTable> {
    if (spec.kind !== 'vector' && spec.kind !== 'scan' && BM25_COLUMNS.has(spec.column) && spec.select.includes('_score')) {
      return this.runText(spec);
    }
    const mainSpec = spec.kind === 'vector' && this.opts.refineMain && !spec.refineFactor ? { ...spec, refineFactor: 1 } : spec;
    const [m, s] = await this.both(() => Promise.all([this.main.runTable(mainSpec), this.side.runTable(spec)]));
    return mergeResults(spec, m, s);
  }

  /** A text spec: with side hits, both tables' rows rescored on main + side
   *  statistics, then merged. If the statistics or the rescoring fail (other
   *  than a gone snapshot), the plain merge stands, with one warning per
   *  snapshot: the rescoring never fails a search that worked without it. */
  private async runText(spec: TextSpec): Promise<ArrowTable> {
    const added = spec.select.includes(spec.column) ? undefined : spec.column;
    const select = added ? [...spec.select, added] : spec.select;
    const [m, s] = await this.both(() => Promise.all([
      this.main.runTable({ ...spec, select }),
      this.side.runTable({ ...spec, select, limit: spec.limit * SIDE_OVERFETCH }),
    ]));
    const plain = (): ArrowTable => mergeResults(spec, dropColumn(m, added), dropColumn(s, added));
    if (s.numRows === 0) return plain();
    const stats = (this.textStats ??= {
      // N as the index counts it: stored rows, deleted ones included (a
      // fold-in's optimize keeps deletions it does not compact).
      main: new TableTextStats(this.main, () => this.main.physicalRows().catch(async () => (await this.main.countRows()) + (this.opts.mainDeletedRows ?? 0))),
      side: new TableTextStats(this.side, () => this.side.physicalRows().catch(() => this.side.countRows())),
    });
    try {
      const [m2, s2] = await this.both(() => rescore(spec, [m, s], added, stats.main, stats.side));
      return mergeResults(spec, m2, s2);
    } catch (err) {
      if (err instanceof SnapshotGoneError) throw err;
      if (!this.rescoreWarned) {
        this.rescoreWarned = true;
        console.error(`[knowledge-core] WARN side index generation ${this.opts.generation}: text rescoring failed, plain merge used: ${errorText(err).slice(0, 200)}`);
      }
      return plain();
    }
  }

  async run(spec: QuerySpec): Promise<any[]> {
    return (await this.runTable(spec)).toArray();
  }

  async runArrow(spec: QuerySpec): Promise<Uint8Array> {
    return arrowToIPC(await this.runTable(spec));
  }

  /** Main's indexes: the side is built with the same set (checked when the
   *  snapshot opens), less the vector index it never has. */
  listIndices(): Promise<IndexInfo[]> {
    return this.both(() => this.main.listIndices());
  }

  async countRows(): Promise<number> {
    const [m, s] = await this.both(() => Promise.all([this.main.countRows(), this.side.countRows()]));
    return m + s;
  }

  private async both<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (isVersionGone(err)) throw new SnapshotGoneError(this.opts.generation, `snapshot-gone: ${errorText(err).slice(0, 200)}`);
      throw err;
    }
  }
}

/** Lance's errors for a version whose files were cleaned up under a reader
 *  that holds it (0.27.2): a data or index file `lance error: Not found:
 *  <path>` or `Object at location <path> not found`, or `…/_versions/<n>.manifest
 *  was not found` on checkout. Other errors (a bad column, say) are not this one. */
export function isVersionGone(err: unknown): boolean {
  return /lance error: Not found: \S|Object at location \S+ not found|\.manifest was not found/i.test(errorText(err));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Merges one spec's results from main (`m`) and side (`s`). */
export function mergeResults(spec: QuerySpec, m: ArrowTable, s: ArrowTable): ArrowTable {
  const order: Array<[0 | 1, number]> = [];
  for (let i = 0; i < m.numRows; i++) order.push([0, i]);
  for (let i = 0; i < s.numRows; i++) order.push([1, i]);
  if (spec.kind !== 'scan') {
    const key = spec.kind === 'vector' ? '_distance' : '_score';
    const sign = spec.kind === 'vector' ? 1 : -1;
    const cols = [m.getChild(key), s.getChild(key)];
    const ids = [m.getChild('id'), s.getChild('id')];
    if (cols[0] && cols[1]) {
      const at = (col: any, i: number): number => Number(col.get(i));
      order.sort(([sa, ia], [sb, ib]) => {
        const d = sign * (at(cols[sa], ia) - at(cols[sb], ib));
        if (d !== 0) return d;
        if (sa !== sb) return sa - sb;
        if (!ids[0] || !ids[1]) return 0;
        const a = String(ids[sa]!.get(ia));
        const b = String(ids[sb]!.get(ib));
        return a < b ? -1 : a > b ? 1 : 0;
      });
    }
  }
  const take = spec.limit !== undefined ? order.slice(0, spec.limit) : order;
  // Consecutive rows of one table go as one slice.
  const parts: ArrowTable[] = [];
  const src = [m, s];
  for (let k = 0; k < take.length;) {
    const [t, start] = take[k];
    let end = start + 1;
    while (k + (end - start) < take.length && take[k + (end - start)][0] === t && take[k + (end - start)][1] === end) end++;
    parts.push(src[t].slice(start, end));
    k += end - start;
  }
  // An empty result may have no record batch, which Table.slice can't take.
  if (parts.length === 0) return m.numRows === 0 ? m : m.slice(0, 0);
  return parts.length === 1 ? parts[0] : parts[0].concat(...parts.slice(1));
}
