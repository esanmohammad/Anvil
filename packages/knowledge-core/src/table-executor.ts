import { createRequire } from 'node:module';

/** One LanceDB read as data. VectorStore's reads issue only these shapes;
 *  `buildQuery` turns a spec into the LanceDB query, so every executor runs
 *  exactly the same query. `where` is applied last; `select` always names the
 *  columns, so the `vector` column is never read. */
export type QuerySpec =
  /** `search(vector).select().limit().nprobes()[.refineFactor()][.where()]` */
  | { kind: 'vector'; vector: Float32Array; nprobes: number; refineFactor?: number; select: string[]; limit: number; where?: string }
  /** `search(text, 'fts', column).select().limit()[.where()]` */
  | { kind: 'fts'; text: string; column: string; select: string[]; limit: number; where?: string }
  /** `query().fullTextSearch(new MatchQuery(text, column[, {operator: And}])).select().limit()[.where()]` */
  | { kind: 'match'; text: string; column: string; and?: boolean; select: string[]; limit: number; where?: string }
  /** `query().fullTextSearch(new PhraseQuery(text, column)).select().limit()[.where()]` */
  | { kind: 'phrase'; text: string; column: string; select: string[]; limit: number; where?: string }
  /** `query().where().select()[.limit()]` */
  | { kind: 'scan'; where: string; select: string[]; limit?: number };

/** One entry of `table.listIndices()`. */
export interface IndexInfo {
  name: string;
  indexType: string;
  columns: string[];
}

/** Runs VectorStore's reads on a table: its own (LocalExecutor) or one in
 *  another process. */
export interface TableExecutor {
  /** The rows, exactly as LanceDB's `.toArray()` returns them. */
  run(spec: QuerySpec): Promise<any[]>;
  /** The same result as Arrow IPC stream bytes (`rowsFromIPC` → run's rows). */
  runArrow(spec: QuerySpec): Promise<Uint8Array>;
  listIndices(): Promise<IndexInfo[]>;
  countRows(): Promise<number>;
}

/** How a LocalExecutor runs specs. */
export interface LocalExecutorOptions {
  /** Vector queries use this distance type (a table with no vector index,
   *  searched flat to match another table's index: the side index). */
  distanceType?: string;
}

/** The LanceDB query for `spec` on `table` (a lancedb.Table), not yet run. */
export async function buildQuery(table: any, spec: QuerySpec, opts?: LocalExecutorOptions): Promise<any> {
  let query: any;
  switch (spec.kind) {
    case 'vector':
      query = table.search(spec.vector).select(spec.select).limit(spec.limit).nprobes(spec.nprobes);
      if (opts?.distanceType) query = query.distanceType(opts.distanceType);
      if (spec.refineFactor) query = query.refineFactor(spec.refineFactor);
      break;
    case 'fts':
      query = table.search(spec.text, 'fts', spec.column).select(spec.select).limit(spec.limit);
      break;
    case 'match': {
      const { MatchQuery, Operator } = await import('@lancedb/lancedb');
      const match = new MatchQuery(spec.text, spec.column, spec.and ? { operator: Operator.And } : undefined);
      query = table.query().fullTextSearch(match).select(spec.select).limit(spec.limit);
      break;
    }
    case 'phrase': {
      const lancedb = await import('@lancedb/lancedb');
      const phrase = new (lancedb as any).PhraseQuery(spec.text, spec.column);
      query = table.query().fullTextSearch(phrase).select(spec.select).limit(spec.limit);
      break;
    }
    case 'scan':
      // `.query().where()`: the legacy `.filter()` is a no-op on this binding
      // (silently returns nothing).
      query = table.query().where(spec.where).select(spec.select);
      return spec.limit !== undefined ? query.limit(spec.limit) : query;
  }
  return spec.where ? query.where(spec.where) : query;
}

/** Runs specs on a LanceDB table this process opened. */
export class LocalExecutor implements TableExecutor {
  constructor(private readonly table: any, private readonly opts?: LocalExecutorOptions) {} // lancedb.Table

  async run(spec: QuerySpec): Promise<any[]> {
    return (await buildQuery(this.table, spec, this.opts)).toArray();
  }

  async runArrow(spec: QuerySpec): Promise<Uint8Array> {
    return arrowToIPC(await this.runTable(spec));
  }

  /** The result as the Arrow table LanceDB returns (`run` is its rows). */
  async runTable(spec: QuerySpec): Promise<import('apache-arrow').Table> {
    return (await buildQuery(this.table, spec, this.opts)).toArrow();
  }

  listIndices(): Promise<IndexInfo[]> {
    return this.table.listIndices();
  }

  countRows(): Promise<number> {
    return this.table.countRows();
  }

  /** Rows stored, deleted ones included (what a full-text index built over
   *  the fragments counts in its statistics until deletions are compacted).
   *  Lance gives fragment lengths only as min/max/integer mean: exact for one
   *  or two fragments, else within numFragments / 2. */
  async physicalRows(): Promise<number> {
    const { numFragments: n, lengths: f } = (await this.table.stats()).fragmentStats;
    if (n <= 0) return 0;
    if (n === 1) return f.max;
    if (n === 2) return f.min + f.max;
    return Math.round(f.mean * n + (n - 1) / 2);
  }
}

/** A spec as JSON-safe data, with a vector spec's query vector moved out. */
export type WireQuerySpec = Exclude<QuerySpec, { kind: 'vector' }> | Omit<Extract<QuerySpec, { kind: 'vector' }>, 'vector'>;

/** `spec` for the wire: JSON-safe data plus the query vector as raw Float32
 *  bytes (empty for other kinds). `decodeQuerySpec` reverses it. */
export function encodeQuerySpec(spec: QuerySpec): { spec: WireQuerySpec; body: Uint8Array } {
  if (spec.kind !== 'vector') return { spec, body: new Uint8Array(0) };
  const { vector, ...rest } = spec;
  return { spec: rest, body: new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength) };
}

export function decodeQuerySpec(spec: WireQuerySpec, body: Uint8Array): QuerySpec {
  if (spec.kind !== 'vector') return spec as QuerySpec;
  // Copied: a Float32Array view needs a 4-byte-aligned offset, which a slice
  // of a received frame needn't have.
  return { ...spec, vector: new Float32Array(Uint8Array.from(body).buffer) };
}

let lanceArrowModule: typeof import('apache-arrow') | undefined;
/** apache-arrow as LanceDB loads it. The package's ESM build is a separate
 *  module instance whose IPC writer doesn't recognise LanceDB's tables (it
 *  writes nothing), so this takes LanceDB's own (CommonJS) copy. Loaded on
 *  first use. */
function lanceArrow(): typeof import('apache-arrow') {
  if (!lanceArrowModule) {
    const lancedbEntry = createRequire(import.meta.url).resolve('@lancedb/lancedb');
    lanceArrowModule = createRequire(lancedbEntry)('apache-arrow') as typeof import('apache-arrow');
  }
  return lanceArrowModule;
}

/** A query result (`query.toArrow()`) as Arrow IPC stream bytes. */
export function arrowToIPC(table: unknown): Uint8Array {
  return lanceArrow().tableToIPC(table as import('apache-arrow').Table, 'stream');
}

/** Rows from Arrow IPC stream bytes, as `.toArray()` returns them. */
export function rowsFromIPC(bytes: Uint8Array): any[] {
  return lanceArrow().tableFromIPC(bytes).toArray();
}
