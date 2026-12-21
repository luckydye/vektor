import { invoke } from "#core/client.ts";
import type { PropertyFilter, SearchResult } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { recordSearchDuration } from "#observability/metrics.ts";

interface SearchDocumentsOptions {
  limit?: number;
  cursor?: string;
  filters?: PropertyFilter[];
  parentId?: string;
  strict?: boolean;
  queryEmbedding?: number[] | null;
}

export async function searchDocuments(
  s: SpaceStore,
  docIds: string[] | null,
  query: string,
  options: SearchDocumentsOptions = {},
): Promise<{ results: SearchResult[]; nextCursor: string | null }> {
  const startedAt = performance.now();
  const page = await invoke(s, "search.query", { ...options, docIds, query });
  recordSearchDuration((performance.now() - startedAt) / 1000);
  return page;
}
