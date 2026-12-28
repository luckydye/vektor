import { type CoreActor, invoke } from "#core/client.ts";
import type { PropertyFilter, SearchResult } from "#core/types.ts";
import { recordSearchDuration } from "#observability/metrics.ts";

interface SearchDocumentsOptions {
  limit?: number;
  cursor?: string;
  filters?: PropertyFilter[];
  parentId?: string;
  strict?: boolean;
  includeDrafts?: boolean;
  queryEmbedding?: number[];
}

export async function searchDocuments(
  spaceId: string,
  docIds: string[] | null,
  query: string,
  options: SearchDocumentsOptions = {},
  actor?: CoreActor,
): Promise<{ results: SearchResult[]; nextCursor: string | null }> {
  const startedAt = performance.now();
  const page = await invoke(
    spaceId,
    "search.query",
    { ...options, docIds, query },
    actor,
  );
  recordSearchDuration((performance.now() - startedAt) / 1000);
  return page;
}
