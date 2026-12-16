/**
 * The side index's quarantined repos, read for the
 * metric, index_status and search notes without letting an unreadable
 * manifest fail them.
 */

import { sideQuarantine, type KnowledgeConfig, type QuarantineStatus } from '@esankhan3/anvil-knowledge-core';
import { getComponentLogger } from '../observability/logger.js';

let warned = false;

/** The quarantined repos, or null (logged once) when the manifest can't be read: unknown. */
export async function quarantinedOrNull(project: string, knowledgeConfig: KnowledgeConfig): Promise<QuarantineStatus[] | null> {
  try {
    return await sideQuarantine(project, knowledgeConfig);
  } catch (err) {
    if (!warned) {
      warned = true;
      getComponentLogger('code-search-mcp').warn(`side index quarantine unknown: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}
