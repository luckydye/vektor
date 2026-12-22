import { invoke } from "#core/client.ts";
import type { PropertyFilter, SearchResult } from "#core/types.ts";
import { recordSearchDuration } from "#observability/metrics.ts";
import type { Platform } from "#platform/platform.ts";

interface SearchDocumentsOptions {
  limit?: number;
  cursor?: string;
  filters?: PropertyFilter[];
  parentId?: string;
  strict?: boolean;
  queryEmbedding?: number[];
}

export async function searchDocuments(
  platform: Platform,
  spaceId: string,
  docIds: string[] | null,
  query: string,
  options: SearchDocumentsOptions = {},
): Promise<{ results: SearchResult[]; nextCursor: string | null }> {
  const startedAt = performance.now();
  const page = await invoke(spaceId, "search.query", { ...options, docIds, query });
  recordSearchDuration((performance.now() - startedAt) / 1000);
  return page;
}
