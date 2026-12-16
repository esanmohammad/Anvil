// Code chunk — atomic unit of knowledge
export interface CodeChunk {
  id: string;                    // deterministic: sha256(repoName, filePath, startLine, endLine)
  filePath: string;              // relative to repo root
  repoName: string;
  project: string;
  startLine: number;
  endLine: number;
  content: string;               // raw source code
  contextPrefix: string;         // structural context (file path, scope chain, imports)
  contextualizedContent: string; // contextPrefix + '\n' + content (what gets embedded)
  language: string;
  entityType: 'function' | 'class' | 'method' | 'interface' | 'type' | 'const' | 'module' | 'import' | 'block';
  entityName?: string;           // function/class/method/const name
  parentEntity?: string;         // containing class/module, or the entity a split part is nested in
  tokens: number;                // estimated token count (chars/4)
  imports: string[];             // imported symbols
  exports: string[];             // exported symbols
  embedding?: number[];          // vector (populated during indexing)
}

// Cross-repo relationship detected from code analysis
export interface CrossRepoEdge {
  sourceRepo: string;
  sourceNode: string;            // file::entity or entity name
  targetRepo: string;
  targetNode: string;
  edgeType: 'shared-type' | 'shared-dep' | 'api-contract' | 'event-schema' |
            'kafka' | 'http' | 'grpc' | 'database' | 'env-var' | 'npm-dep' |
            'workspace-dep' | 'workspace-import' | 'llm-inferred' |
            'redis' | 's3' | 'proto' | 'docker-compose' | 'k8s-service' | 'shared-constant';
  evidence: string;              // what was matched
  confidence: number;            // 0-1
}

// ---------------------------------------------------------------------------
// Workspace detection — universal monorepo package discovery
// ---------------------------------------------------------------------------

/** One discovered package within a workspace */
export interface WorkspacePackage {
  name: string;           // package name from manifest (e.g., '@popup-forms/ui-kit')
  path: string;           // absolute path to package root
  relativePath: string;   // relative to repo root (e.g., 'packages/ui-kit')
  ecosystem: string;      // detected ecosystem identifier
  manifestFile: string;   // which file was parsed (e.g., 'package.json')
  dependencies: string[]; // declared dependency package names
}

/** Full workspace map for a single repo */
export interface WorkspaceMap {
  repoPath: string;
  packages: WorkspacePackage[];
  nameToPackage: Map<string, WorkspacePackage>;
  pathAliases: Map<string, string>;  // tsconfig/alias → resolved relative path
}

// Scored retrieval result
export interface ScoredChunk {
  chunk: CodeChunk;
  score: number;
  source: 'vector' | 'bm25' | 'graph' | 'fused' | 'exact' | 'phrase';
}

// `RetrievalMode` is re-exported via retriever.ts now that retriever lives in
// the shared package. Kept that as the canonical home (lives next to the class
// that consumes it). The duplicate definition was a Phase 3 stop-gap so
// rag-evaluator could move while retriever was still in cli/mcp.

// Full retrieval result
export interface RetrievalResult {
  chunks: ScoredChunk[];
  graphContext: string;           // graph-based context (related modules, dependencies)
  totalTokens: number;
  query: string;
}

// Index statistics
export interface IndexStats {
  project: string;
  repos: Array<{ name: string; chunkCount: number; language: string }>;
  totalChunks: number;
  totalTokens: number;
  embeddingProvider: string;
  embeddingDimensions: number;
  crossRepoEdges: number;
  lastIndexed: string;
  indexDurationMs: number;
  /** Vector-index training + health record (`vector_index.json`); absent until
   *  the table is big enough to index. */
  vectorIndex?: VectorIndexHealth;
}

/** Writer-maintained record of the IVF vector index: what it was last trained
 *  on, how much has been written since (the retrain trigger), and its health at
 *  the end of the last writer run. Persisted as `vector_index.json`. */
export interface VectorIndexHealth {
  /** Index type as LanceDB reports it (IVF_FLAT / IVF_PQ). */
  indexType?: string;
  numPartitions?: number;
  /** Rows the index was last trained on. Absent ⇒ training untracked (index
   *  built before it was recorded) — the next writer run retrains. */
  trainedRows?: number;
  trainedAt?: string;
  /** Rows written since the last training (growth + churn). */
  rowsAddedSinceTrain: number;
  /** Set when a retrain starts, cleared when one completes. */
  retrainStartedAt?: string;
  numIndexedRows?: number;
  /** Rows not yet folded into the index (served by brute-force scan). */
  numUnindexedRows?: number;
  /** Rows written since `nprobes` was last calibrated. Absent on records from
   *  before it was tracked, where calibration happened at the last training. */
  rowsAddedSinceCalibration?: number;
  /** IVF probes per query, calibrated at the last training, server start,
   *  change of method or probe queries, and after growth (see
   *  maintainVectorIndex): the knee of the recall@10 curve (against an exact
   *  scan) on the probe queries — the real queries in calibration_queries.json,
   *  else query-like texts from chunks (short identifier / NL texts, which
   *  embed away from code chunks, so a probe count fit to chunk-like queries
   *  would under-probe). Readers use it when `calibrationKey` is of the
   *  current method, unless CODE_SEARCH_VECTOR_NPROBES or the index config
   *  sets one. */
  nprobes?: number;
  /** That recall@10, and how many probe queries measured it. */
  calibratedRecall?: number;
  calibrationQueries?: number;
  /** Why that count (NprobesCalibration.reason). */
  calibrationReason?: 'knee' | 'target' | 'floor' | 'max';
  /** Recall@10 and ms per query at each probe count the calibration measured. */
  calibrationCurve?: Array<{ nprobes: number; recall: number; ms: number }>;
  /** The calibration method and probe-query source the count came from
   *  (`<method>:real-<hash>` or `<method>:sampled`). Absent on records from
   *  before the knee method. */
  calibrationKey?: string;
  /** Side index only: rows deleted from the table since the last training
   *  (for information; deletes never count toward a retrain). */
  rowsDeletedSinceTrain?: number;
  /** Side index only: since when a due retrain / calibration has waited for
   *  the heavy window. */
  retrainDeferredSince?: string;
  calibrationDeferredSince?: string;
  checkedAt: string;
  lastError?: string;
}

// Embedding provider interface
export interface EmbeddingProvider {
  readonly name: string;
  /** Model id the vectors come from — recorded per repo, checked on open. */
  readonly model?: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
  embedSingle(text: string): Promise<number[]>;
}

// Graphify per-repo output (graph.json format)
export interface GraphifyNode {
  id: string;
  label?: string;
  community?: number;
  type?: string;
  file?: string;
}

export interface GraphifyEdge {
  source: string;
  target: string;
  type?: string;
  confidence?: number;  // 0.0-1.0: edge reliability for weighted BFS
}

export interface GraphifyOutput {
  nodes: GraphifyNode[];
  links: GraphifyEdge[];
}

// Project graph node (namespaced)
export interface ProjectGraphNode {
  id: string;        // "repoName::originalId"
  repo: string;
  label: string;
  community?: number;
  type?: string;
  file?: string;
  centrality?: number;
}

// ---------------------------------------------------------------------------
// LLM-powered project graph (semantic project understanding)
// ---------------------------------------------------------------------------

export interface ProjectGraphMeta {
  generatedAt: string;
  model: string;
  provider: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface RepoRole {
  role: string;
  responsibilities: string[];
  ownsData: string[];
  criticality: 'high' | 'medium' | 'low';
}

export interface ProjectRelationship {
  from: string;
  to: string;
  type: 'sync-http' | 'async-event' | 'shared-db' | 'shared-types' | 'deploys-to' | 'other';
  description: string;
  contract: string;
  criticality: 'high' | 'medium' | 'low';
  direction: 'unidirectional' | 'bidirectional';
}

export interface FlowStep {
  repo: string;
  component: string;
  action: string;
  protocol: string;
  nextStep?: string;
}

export interface KeyFlow {
  name: string;
  trigger: string;
  steps: FlowStep[];
  failureMode: string;
}

export interface CommunityLabel {
  label: string;
  description: string;
  repos: string[];
}

export interface ProjectGraph {
  meta: ProjectGraphMeta;
  architectureSummary: string;
  repoRoles: Record<string, RepoRole>;
  communityLabels: Record<string, CommunityLabel>;
  relationships: ProjectRelationship[];
  keyFlows: KeyFlow[];
}

export interface ProjectGraphStatus {
  exists: boolean;
  generatedAt: string | null;
  model: string | null;
  costUsd: number | null;
}

// ---------------------------------------------------------------------------
// Repo Profiling — autonomous repo understanding (WS-1)
// ---------------------------------------------------------------------------

/** Structured profile of a repository, generated by LLM analysis */
export interface RepoProfile {
  name: string;
  role: 'service' | 'library' | 'cli' | 'worker' | 'gateway' | 'ui' | 'schema' | 'config' | 'monorepo' | 'unknown';
  domain: string;                    // inferred domain/team (e.g., "email-delivery", "billing", "auth")
  description: string;               // 1-2 sentence description of what this repo does
  technologies: string[];            // detected tech stack (languages, frameworks, DBs)
  exposes: ServiceEndpoint[];        // what this repo provides to others
  consumes: ServiceEndpoint[];       // what this repo depends on from others
  entryPoints: string[];             // main entry files (e.g., "cmd/server/main.go")
  profiledAt: string;                // ISO timestamp
  profiledBy: string;                // model used
  fingerprintHash: string;           // hash of fingerprint files — skip re-profiling if unchanged
}

/** A service endpoint (HTTP, Kafka, gRPC, DB, etc.) */
export interface ServiceEndpoint {
  type: 'http' | 'grpc' | 'kafka-producer' | 'kafka-consumer' | 'database' | 'redis' | 's3' | 'websocket' | 'cron' | 'other';
  identifier: string;                // topic name, HTTP path, DB table, etc.
  description: string;
}
