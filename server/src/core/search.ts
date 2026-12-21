import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { recordSearchDuration } from "#observability/metrics.ts";
import type { DocumentMeta } from "./documents.ts";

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

type CoreSearchResult = Omit<SearchResult, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

interface CoreSearchPage {
  results: CoreSearchResult[];
  nextCursor: string | null;
}

function toSearchResult(row: CoreSearchResult): SearchResult {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

export async function searchDocuments(
  s: SpaceStore,
  docIds: string[] | null,
  query: string,
  options: SearchDocumentsOptions = {},
): Promise<{ results: SearchResult[]; nextCursor: string | null }> {
  const startedAt = performance.now();
  const page = await invoke<CoreSearchPage>(s, "search.query", {
    docIds,
    query,
    limit: options.limit,
    cursor: options.cursor,
    filters: options.filters,
    parentId: options.parentId,
    strict: options.strict ?? false,
    queryEmbedding: options.queryEmbedding,
  });
  recordSearchDuration((performance.now() - startedAt) / 1000);
  return {
    results: page.results.map(toSearchResult),
    nextCursor: page.nextCursor,
  };
}
