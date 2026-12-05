/**
 * WS-2: Service Mesh Inference
 *
 * After all repos are profiled (WS-1 produces RepoProfile objects), this module
 * infers the service mesh — how services connect to each other. It replaces the
 * manual `connects:` section in project.yaml.
 *
 * Phase A: Deterministic bottom-up matching of exposed/consumed endpoints.
 * Phase B: LLM gap-filling for orphan repos with no detected connections.
 */

import { createHash } from 'node:crypto';
import { runLLM, getLlmModel } from './claude-runner.js';
import type { RepoProfile, ServiceEndpoint, CrossRepoEdge } from '@esankhan3/anvil-knowledge-core';
import type { BlobStorePort } from './storage/ports.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEPARATOR = '/';

/**
 * Normalize a topic, path, or identifier for fuzzy matching.
 * - Lowercase
 * - Replace dots, dashes, underscores with a common separator
 * - Strip leading/trailing slashes
 * - Strip version prefixes like /api/v1/ or /api/v2/
 */
export function normalizeIdentifier(id: string): string {
  let normalized = id.toLowerCase();

  // Replace common separators with a single canonical separator
  normalized = normalized.replace(/[.\-_]+/g, SEPARATOR);

  // Strip leading/trailing slashes
  normalized = normalized.replace(/^\/+|\/+$/g, '');

  // Strip version prefixes: api/v1/, api/v2/, v1/, etc.
  normalized = normalized.replace(/^(?:api\/)?v\d+\//i, '');

  // Normalize path params: :id, {id}, <id> -> :param
  normalized = normalized.replace(/:[a-zA-Z_]+/g, ':param');
  normalized = normalized.replace(/\{[a-zA-Z_]+\}/g, ':param');
  normalized = normalized.replace(/<[a-zA-Z_]+>/g, ':param');

  return normalized;
}

/**
 * Return a 0-1 similarity score between two identifiers.
 * - Exact match after normalization -> 1.0
 * - One is a substring of the other -> 0.8
 * - Jaccard similarity on path segments -> 0-0.7
 */
export function identifierSimilarity(a: string, b: string): number {
  const na = normalizeIdentifier(a);
  const nb = normalizeIdentifier(b);

  // Exact match
  if (na === nb) return 1.0;

  // Substring match (one contains the other)
  if (na.includes(nb) || nb.includes(na)) return 0.8;

  // Jaccard similarity on path segments
  const segsA = new Set(na.split(SEPARATOR).filter(Boolean));
  const segsB = new Set(nb.split(SEPARATOR).filter(Boolean));

  if (segsA.size === 0 || segsB.size === 0) return 0;

  let intersection = 0;
  for (const seg of segsA) {
    if (segsB.has(seg)) intersection++;
  }

  const union = new Set([...segsA, ...segsB]).size;
  return Math.min(0.7, intersection / union);
}

// ---------------------------------------------------------------------------
// Phase A: Deterministic endpoint matching
// ---------------------------------------------------------------------------

/** Mapping from endpoint type pair to edge type and base confidence */
interface MatchRule {
  producerType: ServiceEndpoint['type'];
  consumerType: ServiceEndpoint['type'];
  edgeType: CrossRepoEdge['edgeType'];
  baseConfidence: number;
  /** Minimum similarity threshold to produce an edge */
  threshold: number;
}

const MATCH_RULES: MatchRule[] = [
  // Kafka: producer -> consumer on same topic
  { producerType: 'kafka-producer', consumerType: 'kafka-consumer', edgeType: 'kafka', baseConfidence: 0.95, threshold: 0.8 },

  // HTTP: exposed path -> consumed path
  { producerType: 'http', consumerType: 'http', edgeType: 'http', baseConfidence: 0.85, threshold: 0.6 },

  // gRPC: exposed service -> consumed service
  { producerType: 'grpc', consumerType: 'grpc', edgeType: 'grpc', baseConfidence: 0.95, threshold: 0.8 },

  // Database: shared table references
  { producerType: 'database', consumerType: 'database', edgeType: 'database', baseConfidence: 0.8, threshold: 0.8 },

  // Redis: shared key patterns
  { producerType: 'redis', consumerType: 'redis', edgeType: 'redis', baseConfidence: 0.75, threshold: 0.7 },

  // S3: shared bucket identifiers
  { producerType: 's3', consumerType: 's3', edgeType: 's3', baseConfidence: 0.8, threshold: 0.8 },
];

/**
 * Phase A: Bottom-up deterministic matching of endpoints across repos.
 * Matches `exposes` from one repo with `consumes` from another using
 * type-specific rules and fuzzy identifier comparison.
 */
export function matchEndpoints(profiles: RepoProfile[]): CrossRepoEdge[] {
  const edges: CrossRepoEdge[] = [];
  const seen = new Set<string>();

  for (const rule of MATCH_RULES) {
    // Database/Redis/S3: bidirectional — both sides "consume" the same resource.
    // Use exposes-to-exposes matching as well as exposes-to-consumes.
    const isBidirectional = ['database', 'redis', 's3'].includes(rule.producerType);

    for (let i = 0; i < profiles.length; i++) {
      for (let j = 0; j < profiles.length; j++) {
        if (i === j) continue;

        const repoA = profiles[i];
        const repoB = profiles[j];

        // For bidirectional resources, only match i < j to avoid duplicates
        if (isBidirectional && i > j) continue;

        // Collect endpoints by matching type
        const exposedA = repoA.exposes.filter(e => e.type === rule.producerType);
        const consumedB = isBidirectional
          // For shared resources, also look in exposes of the other repo
          ? [...repoB.consumes.filter(e => e.type === rule.consumerType), ...repoB.exposes.filter(e => e.type === rule.producerType)]
          : repoB.consumes.filter(e => e.type === rule.consumerType);

        for (const exposed of exposedA) {
          for (const consumed of consumedB) {
            const similarity = identifierSimilarity(exposed.identifier, consumed.identifier);
            if (similarity < rule.threshold) continue;

            const confidence = rule.baseConfidence * similarity;
            const edgeKey = `${repoA.name}:${repoB.name}:${rule.edgeType}:${normalizeIdentifier(exposed.identifier)}`;

            if (seen.has(edgeKey)) continue;
            seen.add(edgeKey);

            edges.push({
              sourceRepo: repoA.name,
              sourceNode: exposed.identifier,
              targetRepo: repoB.name,
              targetNode: consumed.identifier,
              edgeType: rule.edgeType,
              evidence: `${repoA.name} exposes ${exposed.type}:${exposed.identifier} matched with ${repoB.name} ${isBidirectional ? 'exposes' : 'consumes'} ${consumed.type}:${consumed.identifier} (similarity: ${similarity.toFixed(2)})`,
              confidence: Math.round(confidence * 100) / 100,
            });
          }
        }
      }
    }
  }

  return edges;
}

// ---------------------------------------------------------------------------
// Phase B: LLM gap-filling for orphan repos
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are a software architect analyzing an organization's service architecture.
You will be given profiles of repositories that have NO detected connections to other repos.
Based on their roles, technologies, domains, and descriptions, identify likely connections.

Consider:
- Shared databases (same DB tech + similar domain = likely shared DB)
- Config-driven routing (gateway -> backend services)
- Cron/scheduler -> worker relationships
- Shared infrastructure services (logging, auth, notifications)
- Domain proximity (repos in same domain likely interact)

Respond with ONLY valid JSON array:
[
  {
    "source": "repo-name-a",
    "target": "repo-name-b",
    "type": "http|kafka|grpc|database|redis|s3|other",
    "evidence": "Both repos are in email-delivery domain, A is gateway, B is worker",
    "confidence": 0.7
  }
]

Rules:
- Only suggest connections with confidence >= 0.6
- Be conservative — better to miss a connection than hallucinate one
- Use the repo descriptions to understand actual purpose, not just names`;

/** Slim profile shape sent to the LLM (no fingerprints or full endpoint lists) */
interface SlimProfile {
  name: string;
  role: string;
  domain: string;
  description: string;
  technologies: string[];
}

interface LLMInferredEdge {
  source: string;
  target: string;
  type: string;
  evidence: string;
  confidence: number;
}

/**
 * Parse the JSON array of an LLM reply, tolerating markdown fences and prose
 * around it. `complete`: the whole array was read. A reply cut off at the
 * output limit has no closing `]` (its complete objects are still returned);
 * a reply without an array returns none.
 */
function parseJsonArray(raw: string): { items: LLMInferredEdge[]; complete: boolean } {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? { items: parsed, complete: true } : { items: [], complete: false };
  } catch { /* walk the array below */ }
  const start = cleaned.indexOf('[');
  if (start < 0) return { items: [], complete: false };
  const items: LLMInferredEdge[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objectStart = -1;
  for (let i = start + 1; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth++ === 0) objectStart = i;
    } else if (ch === '}' && depth > 0) {
      if (--depth === 0) {
        try { items.push(JSON.parse(cleaned.slice(objectStart, i + 1))); } catch { /* skip a malformed object */ }
      }
    } else if (ch === ']' && depth === 0) {
      return { items, complete: true };
    }
  }
  return { items, complete: false };
}

/**
 * Map a raw type string from the LLM to a valid edgeType, falling back to 'llm-inferred'.
 */
function toEdgeType(raw: string): CrossRepoEdge['edgeType'] {
  const valid: CrossRepoEdge['edgeType'][] = [
    'http', 'kafka', 'grpc', 'database', 'redis', 's3',
  ];
  const lower = raw.toLowerCase();
  const match = valid.find(v => v === lower);
  return match ?? 'llm-inferred';
}

/** Orphans per Phase B call, so the edges of one batch fit a reply's output
 *  limit (8k tokens). */
const ORPHAN_BATCH = 25;
/** Other repos of the batch's domain sent along as candidate other ends. */
const DOMAIN_CONTEXT = 40;
/** Most-connected repos of other domains sent with every batch, as candidates
 *  for cross-domain links (shared auth, notifications, gateways). */
const CROSS_DOMAIN_HUBS = 15;
/** Phase B calls in flight at once. */
const CALL_CONCURRENCY = 4;
/** Each batch's complete parsed answer, keyed by a hash of provider + model + prompt. */
const ANSWERS_KEY = 'service_mesh_answers.json';

/** A repo another repo's edge reaches is not an orphan. */
type LinkedPair = { sourceRepo: string; targetRepo: string };

const slim = (p: RepoProfile): SlimProfile => ({
  name: p.name,
  role: p.role,
  domain: p.domain,
  description: p.description,
  technologies: p.technologies,
});

/** Distinct other repos each repo is linked with. Self-edges (a monorepo's
 *  workspace packages depending on each other) link a repo to nothing. */
function linkDegrees(edges: LinkedPair[]): Map<string, number> {
  const partners = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    if (!partners.has(a)) partners.set(a, new Set());
    partners.get(a)!.add(b);
  };
  for (const e of edges) {
    if (e.sourceRepo === e.targetRepo) continue;
    add(e.sourceRepo, e.targetRepo);
    add(e.targetRepo, e.sourceRepo);
  }
  return new Map([...partners].map(([repo, set]) => [repo, set.size]));
}

/**
 * Phase B: Use an LLM to infer connections for orphan repos (repos no edge in
 * `existingEdges` links to another repo). Orphans go out in batches of
 * ORPHAN_BATCH from one domain, so every reply fits the output limit. Each
 * batch also carries up to DOMAIN_CONTEXT other repos of that domain and the
 * CROSS_DOMAIN_HUBS most-connected repos of other domains, the likely other
 * ends, most-connected first. A batch whose prompt is unchanged reuses its
 * answer stored in `blobs` instead of calling the LLM again. A failed batch,
 * a reply cut off at the output limit or one without a JSON array is not
 * stored, so it is asked again next run; only if every batch fails does this
 * throw.
 */
export async function inferOrphanConnections(
  profiles: RepoProfile[],
  existingEdges: LinkedPair[],
  opts?: {
    model?: string;
    provider?: 'claude' | 'gemini';
    blobs?: Pick<BlobStorePort, 'getJson' | 'putJson'>;
    log?: (msg: string) => void;
  },
): Promise<CrossRepoEdge[]> {
  const log = opts?.log ?? (() => {});
  const degree = linkDegrees(existingEdges);
  const isOrphan = (p: RepoProfile) => !degree.has(p.name);
  if (!profiles.some(isOrphan)) return [];
  // Most-connected first, then by name: a stable order, so unchanged inputs
  // yield the same prompts (and so the stored answers) run after run.
  const byLinks = (a: RepoProfile, b: RepoProfile) =>
    (degree.get(b.name) ?? 0) - (degree.get(a.name) ?? 0) || a.name.localeCompare(b.name);

  const byDomain = new Map<string, RepoProfile[]>();
  for (const p of profiles) {
    const domain = p.domain || 'unknown';
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain)!.push(p);
  }
  const hubs = profiles.filter(p => !isOrphan(p)).sort(byLinks);
  const batches: Array<{ domain: string; orphans: RepoProfile[]; context: RepoProfile[] }> = [];
  for (const domain of [...byDomain.keys()].sort()) {
    const members = byDomain.get(domain)!.slice().sort(byLinks);
    const domainOrphans = members.filter(isOrphan);
    const otherHubs = hubs.filter(p => (p.domain || 'unknown') !== domain).slice(0, CROSS_DOMAIN_HUBS);
    for (let i = 0; i < domainOrphans.length; i += ORPHAN_BATCH) {
      const batch = domainOrphans.slice(i, i + ORPHAN_BATCH);
      const inBatch = new Set(batch.map(p => p.name));
      const neighbours = members.filter(p => !inBatch.has(p.name)).slice(0, DOMAIN_CONTEXT);
      batches.push({ domain, orphans: batch, context: [...batch, ...neighbours, ...otherHubs] });
    }
  }

  const model = opts?.model ?? getLlmModel();
  const provider = opts?.provider ?? 'claude';
  const stored = (opts?.blobs ? await opts.blobs.getJson<Record<string, LLMInferredEdge[]>>(ANSWERS_KEY).catch(() => null) : null) ?? {};
  const answers: Record<string, LLMInferredEdge[]> = {};
  const perBatch: LLMInferredEdge[][] = [];
  let calls = 0;
  const failures: string[] = [];

  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < batches.length) {
      const index = next++;
      const { domain, orphans, context } = batches[index];
      const userPrompt = `The following repos have NO detected connections to any other repo:\n${JSON.stringify(orphans.map(p => p.name), null, 2)}\n\nHere are profiles of those repos, their domain neighbors and the most-connected repos of other domains:\n${JSON.stringify(context.map(slim), null, 2)}\n\nIdentify likely connections between these orphan repos and any other repo listed above.`;
      const key = createHash('sha256').update(`${provider}\n${model}\n${SYSTEM_PROMPT}\n${userPrompt}`).digest('hex');
      if (stored[key]) {
        perBatch[index] = answers[key] = stored[key];
        continue;
      }
      calls++;
      try {
        const result = await runLLM(userPrompt, SYSTEM_PROMPT, { model, provider: opts?.provider, timeoutMs: 300_000 });
        const parsed = parseJsonArray(result.result);
        perBatch[index] = parsed.items;
        if (parsed.complete) answers[key] = parsed.items;
        else if (parsed.items.length > 0) {
          log(`Phase B: the reply for ${orphans.length} orphan(s) of "${domain}" was cut off at the output limit; kept its ${parsed.items.length} complete edge(s), asked again next run.`);
        } else {
          log(`Phase B: the reply for ${orphans.length} orphan(s) of "${domain}" had no JSON array of edges; asked again next run.`);
        }
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CALL_CONCURRENCY, batches.length) }, lane));

  if (failures.length === batches.length) throw new Error(failures[0]);
  if (failures.length > 0) {
    log(`Phase B: ${failures.length} of ${batches.length} batches failed (${failures[0].slice(0, 200)}); they are asked again next run.`);
  }
  log(`Phase B: ${batches.length} batch(es), ${batches.length - calls} reused unchanged, ${calls} LLM call(s).`);
  if (opts?.blobs) {
    // Only this run's complete answers, so answers for prompts that no longer occur go.
    await opts.blobs.putJson(ANSWERS_KEY, answers).catch((err) => log(`Phase B: storing the answers failed: ${err}`));
  }
  // In batch order, whichever reply came back first, so equal inputs give equal edges.
  const inferred = perBatch.flatMap((items) => items ?? []);

  // Validate repo names exist and confidence threshold
  const profileNames = new Set(profiles.map(p => p.name));

  return inferred
    .filter(
      e =>
        e.confidence >= 0.6 &&
        profileNames.has(e.source) &&
        profileNames.has(e.target) &&
        e.source !== e.target,
    )
    .map(e => ({
      sourceRepo: e.source,
      sourceNode: 'inferred',
      targetRepo: e.target,
      targetNode: 'inferred',
      edgeType: toEdgeType(e.type),
      evidence: `[LLM-inferred] ${e.evidence}`,
      confidence: Math.round(e.confidence * 100) / 100,
    }));
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Infer the service mesh from a set of repo profiles.
 *
 * 1. Phase A: Deterministic endpoint matching (no LLM)
 * 2. Identify orphan repos (no connections)
 * 3. Phase B: LLM gap-filling for orphans (optional)
 * 4. Merge and deduplicate edges
 *
 * @returns All inferred CrossRepoEdge connections
 */
export async function inferServiceMesh(
  profiles: RepoProfile[],
  opts?: {
    model?: string;
    provider?: 'claude' | 'gemini';
    onProgress?: (msg: string) => void;
    skipLlm?: boolean;
    /** Edges found by other means (code signals): a repo they reach is not an orphan. */
    knownEdges?: LinkedPair[];
    /** Keeps each Phase B batch's answer, so an unchanged batch isn't asked again. */
    blobs?: Pick<BlobStorePort, 'getJson' | 'putJson'>;
  },
): Promise<CrossRepoEdge[]> {
  const progress = opts?.onProgress ?? (() => {});

  // Phase A: Deterministic matching
  progress(`Matching endpoints across ${profiles.length} repos...`);
  const deterministicEdges = matchEndpoints(profiles);
  progress(`Phase A: Found ${deterministicEdges.length} deterministic edges.`);

  // Identify orphans
  const linked: LinkedPair[] = [...deterministicEdges, ...(opts?.knownEdges ?? [])];
  const degree = linkDegrees(linked);
  const orphanCount = profiles.filter(p => !degree.has(p.name)).length;

  // Phase B: LLM gap-filling
  let llmEdges: CrossRepoEdge[] = [];
  if (orphanCount > 0 && opts?.skipLlm !== true) {
    progress(`Phase B: ${orphanCount} orphan repo(s) detected. Inferring connections via LLM...`);
    try {
      llmEdges = await inferOrphanConnections(profiles, linked, {
        model: opts?.model,
        provider: opts?.provider,
        blobs: opts?.blobs,
        log: progress,
      });
      progress(`Phase B: Inferred ${llmEdges.length} additional edges.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      progress(`Phase B: LLM inference failed — ${message}. Continuing with deterministic edges only.`);
    }
  } else if (orphanCount === 0) {
    progress('Phase B: No orphan repos — skipping LLM inference.');
  } else {
    progress('Phase B: Skipped (skipLlm=true).');
  }

  // Merge and deduplicate
  const allEdges = [...deterministicEdges, ...llmEdges];
  const deduped = deduplicateEdges(allEdges);

  progress(`Service mesh: ${deduped.length} total edges (${deterministicEdges.length} deterministic, ${llmEdges.length} LLM-inferred).`);
  return deduped;
}

/**
 * Deduplicate edges by (sourceRepo, targetRepo, edgeType, normalizedIdentifier).
 * When duplicates exist, keep the one with higher confidence.
 */
function deduplicateEdges(edges: CrossRepoEdge[]): CrossRepoEdge[] {
  const map = new Map<string, CrossRepoEdge>();

  for (const edge of edges) {
    const key = [
      edge.sourceRepo,
      edge.targetRepo,
      edge.edgeType,
      normalizeIdentifier(edge.sourceNode),
      normalizeIdentifier(edge.targetNode),
    ].join('::');

    const existing = map.get(key);
    if (!existing || edge.confidence > existing.confidence) {
      map.set(key, edge);
    }
  }

  return Array.from(map.values());
}
