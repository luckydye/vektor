import { invoke } from "#core/client.ts";
import type { DocumentMeta } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { recordSearchDuration } from "#observability/metrics.ts";

export type SearchResult = DocumentMeta & {
  rank: number;
  snippet: string;
};

interface PropertyValueFilter {
  key: string;
  value: string | null;
}

interface PropertyRangeFilter {
  key: string;
  from?: string;
  before?: string;
}

export type PropertyFilter = PropertyValueFilter | PropertyRangeFilter;

const FILTER_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export function parseFilterDate(value: string): number | null {
  if (!FILTER_DATE_PATTERN.test(value)) return null;
  const time = Date.parse(value.replace(" ", "T"));
  return Number.isNaN(time) ? null : time;
}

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
