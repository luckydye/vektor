import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { recordSearchDuration } from "#observability/metrics.ts";
import type { DocumentMeta } from "./documents.ts";
import type { FileRow, PropertyRow } from "./rows.ts";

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

interface DocumentIndexSource {
  content: string;
  properties: PropertyRow[];
  files: FileRow[];
}

type CorePropertyRow = Omit<PropertyRow, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

type CoreFileRow = Omit<FileRow, "updatedAt"> & { updatedAt: number | null };

type CoreDocumentIndexSource = {
  content: string;
  properties: CorePropertyRow[];
  files: CoreFileRow[];
};

function toDocumentIndexSource(source: CoreDocumentIndexSource): DocumentIndexSource {
  return {
    content: source.content,
    properties: source.properties.map((row) => ({
      ...row,
      createdAt: new Date(row.createdAt * 1000),
      updatedAt: new Date(row.updatedAt * 1000),
    })),
    files: source.files.map((row) => ({
      ...row,
      updatedAt: row.updatedAt === null ? null : new Date(row.updatedAt * 1000),
    })),
  };
}

export async function readDocumentType(
  s: SpaceStore,
  documentId: string,
): Promise<{ type: string | null } | null> {
  return invoke<{ type: string | null } | null>(s, "search.readDocumentType", {
    id: documentId,
  });
}

export async function readDocumentIndexSource(
  s: SpaceStore,
  documentId: string,
  options: { includeContent: boolean },
): Promise<DocumentIndexSource | null> {
  const source = await invoke<CoreDocumentIndexSource | null>(
    s,
    "search.readDocumentIndexSource",
    { id: documentId, includeContent: options.includeContent },
  );
  return source ? toDocumentIndexSource(source) : null;
}

export async function readIndexableDocumentIds(s: SpaceStore): Promise<string[]> {
  return invoke<string[]>(s, "search.readIndexableDocumentIds");
}

export async function readStaleIndexDocumentIds(
  s: SpaceStore,
  embeddingModel: string,
): Promise<string[]> {
  return invoke<string[]>(s, "search.readStaleIndexDocumentIds", {
    embeddingModel,
  });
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
