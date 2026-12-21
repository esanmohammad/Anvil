/**
 * Minimal Prometheus metrics surface (P7).
 *
 * Zero-dep registry that produces the text-format `/metrics` body: query
 * rate + latency + errors (counters / histogram) and index gauges refreshed
 * at scrape time. The dashboard or prom-scraper can consume the output
 * directly.
 */

export type LabelValues = Record<string, string | number>;

function formatLabels(labels?: LabelValues): string {
  if (!labels) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(labels)) {
    parts.push(`${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  }
  return parts.length ? `{${parts.join(',')}}` : '';
}

function labelKey(labels?: LabelValues): string {
  if (!labels) return '';
  const keys = Object.keys(labels).sort();
  return keys.map((k) => `${k}=${labels[k]}`).join('|');
}

export class Counter {
  readonly name: string;
  readonly help: string;
  private buckets = new Map<string, { labels?: LabelValues; value: number }>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  inc(labels?: LabelValues, value: number = 1): void {
    const key = labelKey(labels);
    const existing = this.buckets.get(key);
    if (existing) existing.value += value;
    else this.buckets.set(key, { labels, value });
  }

  render(): string {
    const lines: string[] = [];
    lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} counter`);
    for (const { labels, value } of this.buckets.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join('\n');
  }
}

export class Gauge {
  readonly name: string;
  readonly help: string;
  private buckets = new Map<string, { labels?: LabelValues; value: number }>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  set(value: number, labels?: LabelValues): void {
    this.buckets.set(labelKey(labels), { labels, value });
  }

  /** Drop every series (a collector that owns the gauge starts each scrape empty). */
  clear(): void {
    this.buckets.clear();
  }

  render(): string {
    const lines: string[] = [];
    lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} gauge`);
    for (const { labels, value } of this.buckets.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join('\n');
  }
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export class Histogram {
  readonly name: string;
  readonly help: string;
  private readonly bucketBounds: number[];
  private buckets = new Map<string, {
    labels?: LabelValues;
    counts: number[];
    sum: number;
    total: number;
  }>();

  constructor(name: string, help: string, bucketBounds: number[] = DEFAULT_BUCKETS) {
    this.name = name;
    this.help = help;
    this.bucketBounds = bucketBounds;
  }

  observe(value: number, labels?: LabelValues): void {
    const key = labelKey(labels);
    let entry = this.buckets.get(key);
    if (!entry) {
      entry = {
        labels,
        counts: new Array(this.bucketBounds.length).fill(0),
        sum: 0,
        total: 0,
      };
      this.buckets.set(key, entry);
    }
    for (let i = 0; i < this.bucketBounds.length; i++) {
      if (value <= this.bucketBounds[i]) entry.counts[i]++;
    }
    entry.sum += value;
    entry.total++;
  }

  render(): string {
    const lines: string[] = [];
    lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} histogram`);
    for (const entry of this.buckets.values()) {
      let cumulative = 0;
      for (let i = 0; i < this.bucketBounds.length; i++) {
        cumulative = entry.counts[i];
        const labels = { ...entry.labels, le: this.bucketBounds[i] };
        lines.push(`${this.name}_bucket${formatLabels(labels)} ${cumulative}`);
      }
      lines.push(`${this.name}_bucket${formatLabels({ ...entry.labels, le: '+Inf' })} ${entry.total}`);
      lines.push(`${this.name}_sum${formatLabels(entry.labels)} ${entry.sum}`);
      lines.push(`${this.name}_count${formatLabels(entry.labels)} ${entry.total}`);
    }
    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------
// Process-wide registry
// ---------------------------------------------------------------------------

class Registry {
  private collectors = new Map<string, Counter | Gauge | Histogram>();

  register<T extends Counter | Gauge | Histogram>(metric: T): T {
    if (!this.collectors.has(metric.name)) this.collectors.set(metric.name, metric);
    return this.collectors.get(metric.name) as T;
  }

  render(): string {
    const parts: string[] = [];
    for (const c of this.collectors.values()) parts.push(c.render());
    return parts.join('\n') + '\n';
  }

  reset(): void {
    this.collectors.clear();
  }
}

export const registry = new Registry();

// ---------------------------------------------------------------------------
// Pre-declared metrics (importable everywhere)
// ---------------------------------------------------------------------------

export const metrics = {
  queriesTotal: registry.register(new Counter('code_search_queries_total', 'Total search queries by mode + repo.')),
  queryDuration: registry.register(new Histogram('code_search_query_duration_seconds', 'Query latency by mode.')),
  indexChunks: registry.register(new Gauge('code_search_index_chunks_total', 'Indexed chunks by project + repo.')),
  indexAge: registry.register(new Gauge('code_search_index_age_seconds', 'Seconds since the last successful index, by project.')),
  vectorIndexUnindexedRows: registry.register(new Gauge('code_search_vector_index_unindexed_rows', 'Rows not yet folded into the vector index (brute-force scanned) by project.')),
  sideQuarantinedRepos: registry.register(new Gauge('code_search_side_quarantined_repos', 'Repos held at their last published side-index state because their changes failed verification, by project (alert on > 0).')),
  vectorIndexGrowthRatio: registry.register(new Gauge('code_search_vector_index_growth_ratio', 'Rows written since the vector index was last trained / rows it was trained on, by project (retrains at CODE_SEARCH_VECTOR_RETRAIN_RATIO).')),
  errors: registry.register(new Counter('code_search_errors_total', 'Errors by kind.')),
  filesTrackedFallback: registry.register(new Counter('code_search_files_tracked_fallback_total', 'list_tree/read_file calls that listed the working tree because git could not list the tracked files, by reason.')),
};

/** The search host's gauges (CODE_SEARCH_SEARCH_HOST=1), registered on first
 *  use so a server without a host renders none of them. */
export function searchHostGauges() {
  return {
    up: registry.register(new Gauge('code_search_search_host_up', 'Whether the search host is serving (1) or down/restarting (0).')),
    restarts: registry.register(new Gauge('code_search_search_host_restarts', 'Times the search host was restarted since the server started.')),
    inFlight: registry.register(new Gauge('code_search_search_host_in_flight', 'Queries the search host is running.')),
    queued: registry.register(new Gauge('code_search_search_host_queued', 'Queries waiting for a search host slot.')),
    queueWait: registry.register(new Gauge('code_search_search_host_queue_wait_seconds', 'Search host queue wait over its last 1000 queries, by quantile.')),
    cacheBytes: registry.register(new Gauge('code_search_search_host_cache_bytes', 'Bytes in the search host\'s LanceDB cache.')),
    rss: registry.register(new Gauge('code_search_search_host_rss_bytes', 'Search host resident memory.')),
  };
}
