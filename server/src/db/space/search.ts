/**
 * The database side of search: the rows, the index columns behind them, and
 * filtering and paging the results. What matches and how it ranks is decided in
 * `#search/ranking.ts`, what goes into the index in `#search/indexing.ts`.
 *
 * The rows, filtering, ranking and paging all live in the Rust core; this module
 * keeps the shapes its consumers expect and the pure helpers they share.
 */

import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { file as fileTable, property } from "#db/schema/space.ts";
import type { DocumentMeta } from "./documents.ts";

// ---------------------------------------------------------------------------
export type SearchResult = DocumentMeta & {
  rank: number;
  snippet: string;
};

/** A string matches that exact value; null matches any document that has the property. */
export interface PropertyValueFilter {
  key: string;
  value: string | null;
}

/** Matches a property whose value, read as a date, is at or after `from` and before `before`. */
export interface PropertyRangeFilter {
  key: string;
  from?: string;
  before?: string;
}

export type PropertyFilter = PropertyValueFilter | PropertyRangeFilter;

export function isPropertyRangeFilter(
  filter: PropertyFilter,
): filter is PropertyRangeFilter {
  return !("value" in filter);
}

const FILTER_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Epoch milliseconds of a date value, or null when it is not a date. */
export function parseFilterDate(value: string): number | null {
  if (!FILTER_DATE_PATTERN.test(value)) return null;
  const time = Date.parse(value.replace(" ", "T"));
  return Number.isNaN(time) ? null : time;
}

export type FileRow = typeof fileTable.$inferSelect;

/** The file columns a document listing needs; `extractedText` is not one. */
export type FileDocumentRow = Pick<
  FileRow,
  "path" | "documentId" | "originalName" | "mimeType" | "size" | "url" | "updatedAt"
>;

export function fileRowToDocument(f: FileDocumentRow): DocumentMeta {
  return {
    id: f.path,
    slug: f.path,
    type: "file",
    currentRev: 0,
    publishedRev: null,
    changeSeq: 0,
    properties: {
      ...(f.originalName ? { title: f.originalName } : {}),
      ...(f.mimeType ? { mimeType: f.mimeType } : {}),
    },
    createdAt: f.updatedAt ?? new Date(0),
    updatedAt: f.updatedAt ?? new Date(0),
    createdBy: "",
    parentId: null,
    readonly: true,
    archived: false,
    fileUrl: f.url ?? undefined,
    fileSize: f.size ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Search index rows
// ---------------------------------------------------------------------------

export interface DocumentIndexSource {
  content: string;
  properties: (typeof property.$inferSelect)[];
  files: FileRow[];
}

export interface DocumentIndex {
  searchText: string;
  searchEmbedding: string;
  searchEmbeddingModel: string;
  searchUpdatedAt: Date;
}

type CorePropertyRow = Omit<typeof property.$inferSelect, "createdAt" | "updatedAt"> & {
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

/**
 * The type on its own, so the indexer can decide whether to load the document's
 * stored body before `readDocumentIndexSource` reads its content column.
 */
export async function readDocumentType(
  s: SpaceStore,
  documentId: string,
): Promise<{ type: string | null } | null> {
  return invoke<{ type: string | null } | null>(s, "search.readDocumentType", {
    id: documentId,
  });
}

/** Everything a document is indexed from: its content, properties and files. */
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

/**
 * The one document write that deliberately does not move `change_seq`: none of
 * these columns is served, and the refresh repeats after every save.
 */
export async function writeDocumentIndex(
  s: SpaceStore,
  documentId: string,
  index: DocumentIndex,
): Promise<void> {
  await invoke(s, "search.writeDocumentIndex", { id: documentId, index });
}

/** Every document can carry an index of its title, properties, and attached files. */
export async function readIndexableDocumentIds(s: SpaceStore): Promise<string[]> {
  return invoke<string[]>(s, "search.readIndexableDocumentIds");
}

/** Documents whose index is missing, from another model, or out of date. */
export async function readStaleIndexDocumentIds(
  s: SpaceStore,
  embeddingModel: string,
): Promise<string[]> {
  return invoke<string[]>(s, "search.readStaleIndexDocumentIds", {
    embeddingModel,
  });
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

// Cursor encodes the index into the deterministically-ordered in-memory
// result set (relevance-ranked, then filtered) of the last returned result.
export function encodeSearchCursor(index: number): string {
  return Buffer.from(JSON.stringify({ i: index })).toString("base64url");
}

export function decodeSearchCursor(cursor: string): { index: number } | null {
  try {
    const { i } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof i !== "number") return null;
    return { index: i };
  } catch {
    return null;
  }
}

export interface SearchDocumentsOptions {
  limit?: number;
  cursor?: string;
  filters?: PropertyFilter[];
  /** Only direct children of this document. */
  parentId?: string;
  /** Passed to `#search/ranking.ts`: the bar a match has to clear. */
  strict?: boolean;
  /**
   * The query vector, for a caller searching several spaces off one embedding.
   * Undefined embeds the query here; null searches by keyword alone.
   */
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

/**
 * Documents matching `query` and `filters`, ranked and paged. `docIds` is the
 * caller's readable set, or null for an unrestricted view. Reads the index as
 * it stands; callers refresh it first through `#search/indexing.ts`.
 */
export async function searchDocuments(
  s: SpaceStore,
  docIds: string[] | null,
  query: string,
  options: SearchDocumentsOptions = {},
): Promise<{ results: SearchResult[]; nextCursor: string | null }> {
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
  return {
    results: page.results.map(toSearchResult),
    nextCursor: page.nextCursor,
  };
}
