/**
 * The database side of search: the rows, the index columns behind them, and
 * filtering and paging the results. What matches and how it ranks is decided in
 * `#search/ranking.ts`, what goes into the index in `#search/indexing.ts`.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { many, one } from "#db/client/query.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { document, file as fileTable, property } from "#db/schema/space.ts";
import {
  canonicalPropertyKey,
  DATE_FILTER_KEY,
  DOCUMENT_TYPE_FILTER_KEY,
  type DocumentProperties,
  parseStoredPropertyValue,
  propertyValueToText,
  readDocumentProperty,
  toDocumentProperties,
  toDocumentPropertiesByDocument,
} from "#documents/properties.ts";
import { embedSearchQuery } from "#search/embedding.ts";
import { rankKeywordMatch, rankSearchCandidates } from "#search/ranking.ts";
import { readDocumentContent } from "./documentContent.ts";
import {
  type DocumentMeta,
  type DocumentMetaRow,
  documentMetaColumns,
} from "./documents.ts";
import { nonArchivedColumnCondition } from "./documentSql.ts";
import {
  type DateWindow,
  dateFilterWindow,
  documentFilterConditions,
  inDateWindows,
  isSqlComparable,
  PROPERTY_KEY_SQL,
} from "./filterConditions.ts";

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

function parseFilterBound(value: string | undefined, unbounded: number): number {
  if (value === undefined) return unbounded;
  const time = parseFilterDate(value);
  if (time === null) throw new Error(`Invalid range filter bound: ${value}`);
  return time;
}

/**
 * Raw `sql` selections bypass drizzle's column codec, so an
 * `integer(mode: "timestamp")` column arrives as the stored unix seconds rather
 * than a `Date` — and the driver hands those back as numeric strings
 * (`"1786455693.0"`), the same loose typing `nonArchivedColumnCondition` guards.
 * Convert at the query boundary; everything downstream works in `Date`.
 */
function storedSecondsToDate(value: string | number): Date {
  const seconds = Number(value);
  // A legacy row holding a date string rather than a number would go NaN here.
  return Number.isNaN(seconds) ? new Date(value) : new Date(seconds * 1000);
}

export type FileRow = typeof fileTable.$inferSelect;

/** The file columns a document listing needs; `extractedText` is not one. */
export type FileDocumentRow = Pick<
  FileRow,
  | "path"
  | "documentId"
  | "originalName"
  | "mimeType"
  | "size"
  | "url"
  | "updatedAt"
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

/**
 * The type on its own, so the indexer can decide whether to load the document's
 * stored body before `readDocumentIndexSource` reads its content column.
 */
export async function readDocumentType(
  s: SpaceStore,
  documentId: string,
): Promise<{ type: string | null } | null> {
  return (
    (await one(
      s.db
        .select({ type: document.type })
        .from(document)
        .where(eq(document.id, documentId)),
    )) ?? null
  );
}

/** Everything a document is indexed from: its content, properties and files. */
export async function readDocumentIndexSource(
  s: SpaceStore,
  documentId: string,
  options: { includeContent: boolean },
): Promise<DocumentIndexSource | null> {
  const doc = await one(
    s.db
      .select({
        content: options.includeContent ? document.content : sql<string>`''`,
        contentKey: options.includeContent ? document.contentKey : sql<null>`NULL`,
      })
      .from(document)
      .where(eq(document.id, documentId)),
  );

  if (!doc) {
    return null;
  }

  return {
    content: await readDocumentContent(s, doc),
    properties: await many(
      s.db.select().from(property).where(eq(property.documentId, documentId)),
    ),
    files: await many(
      s.db.select().from(fileTable).where(eq(fileTable.documentId, documentId)),
    ),
  };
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
  await s.db.update(document).set(index).where(eq(document.id, documentId));
}

/** Every document can carry an index of its title, properties, and attached files. */
export async function readIndexableDocumentIds(s: SpaceStore): Promise<string[]> {
  const rows = await many(s.db.select({ id: document.id }).from(document));

  return rows.map((row) => row.id);
}

/** Documents whose index is missing, from another model, or out of date. */
export async function readStaleIndexDocumentIds(
  s: SpaceStore,
  embeddingModel: string,
): Promise<string[]> {
  const rows = await many(
    s.db
      .select({ id: document.id })
      .from(document)
      .where(
        and(
          sql`(search_embedding IS NULL OR search_text IS NULL OR search_embedding_model IS NULL OR search_embedding_model != ${embeddingModel} OR search_updated_at IS NULL OR search_updated_at < updated_at)`,
          nonArchivedDocumentCondition,
        ),
      ),
  );

  return rows.map((row) => row.id);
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

/**
 * How much of a document's text ranking scores. Bodies are uncapped, and both
 * scoring and snippetting are full passes over the text, so an editor could
 * otherwise make one search read and scan tens of megabytes per document. A
 * snippet comes from the first match, which for a real query is near the top.
 */
const SCORING_TEXT_LIMIT = 8000;

/**
 * How many ids one `IN (…)` carries. Search filters run over every accessible
 * result, which can be the whole space, and SQLite binds one parameter per id.
 */
const ID_BATCH = 500;

function batches<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += ID_BATCH) {
    result.push(items.slice(index, index + ID_BATCH));
  }
  return result;
}

/** Every document's properties in one read, grouped by document. */
async function readProperties(
  s: SpaceStore,
  documentIds: string[],
): Promise<Map<string, DocumentProperties>> {
  const allRows: (typeof property.$inferSelect)[] = [];

  for (const ids of batches(documentIds)) {
    allRows.push(
      ...(await many(
        s.db.select().from(property).where(inArray(property.documentId, ids)),
      )),
    );
  }

  return toDocumentPropertiesByDocument(allRows);
}

/** A page's document rows and properties, read together. */
interface PageData {
  documents: Map<string, DocumentMetaRow>;
  properties: Map<string, DocumentProperties>;
}

/**
 * Reads a page's document rows and properties in one query. A page is at most
 * `limit` documents (500 at the search endpoint's cap), so it fits one `IN`.
 */
async function readPageData(
  s: SpaceStore,
  documentIds: string[],
): Promise<PageData> {
  const documents = new Map<string, DocumentMetaRow>();
  const propertyRows: { documentId: string; key: string; value: string }[] = [];
  if (documentIds.length === 0) {
    return { documents, properties: new Map() };
  }

  const rows = await many(
    s.db
      .select({
        document: documentMetaColumns,
        property: { key: property.key, value: property.value },
      })
      .from(document)
      .leftJoin(property, eq(property.documentId, document.id))
      .where(inArray(document.id, documentIds)),
  );

  for (const row of rows) {
    if (!documents.has(row.document.id)) {
      documents.set(row.document.id, row.document);
    }
    if (row.property?.key != null) {
      propertyRows.push({
        documentId: row.document.id,
        key: row.property.key,
        value: row.property.value ?? "",
      });
    }
  }

  return {
    documents,
    properties: toDocumentPropertiesByDocument(propertyRows),
  };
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

/** A row behind a result, before its properties and document row are read. */
interface RawResult {
  id: string;
  type: string | null;
  userId: string;
  parentId: string | null;
  createdAt: Date;
  updatedAt: Date;
  rank: number;
  snippet: string;
  file?: FileDocumentRow;
}

interface FilterSearch {
  /** The caller's readable documents, or null for an unrestricted view. */
  readable: Set<string> | null;
  /** Position in the result order to start from. */
  startIndex: number;
  limit: number;
  parentId?: string;
  typeFilters: PropertyValueFilter[];
  propertyFilters: PropertyValueFilter[];
  rangeFilters: { key: string; from: number; before: number }[];
  dateWindows: DateWindow[];
  /** The complete filter rule, for rows SQL does not decide on its own. */
  matchesFilters: (properties: DocumentProperties, docType: string | null) => boolean;
  /** Only the filters SQL leaves to memory: ranges and non-ASCII values. */
  matchesResidualFilters: (properties: DocumentProperties) => boolean;
  excludeFiles: boolean;
}

/**
 * Filter-only search: documents newest first, then files. The filters, the
 * readable set and the page are all decided in SQL, so the cost follows the
 * page and not the size of the space. What SQL cannot settle exactly — the
 * time inside a date range, and non-ASCII values — is narrowed to candidates
 * in SQL and settled here, paging in memory over those few.
 */
async function searchByFilters(
  s: SpaceStore,
  search: FilterSearch,
): Promise<{
  rows: RawResult[];
  total: number;
  page: PageData;
}> {
  const { readable, startIndex, limit, parentId, matchesResidualFilters } = search;
  const sqlFilters = search.propertyFilters.filter(isSqlComparable);
  const residualFilters = search.propertyFilters.filter(
    (filter) => !isSqlComparable(filter),
  );
  const settledHere = search.rangeFilters.length > 0 || residualFilters.length > 0;
  const includeFiles = !search.excludeFiles && parentId === undefined;

  const conditions = documentFilterConditions({
    readable,
    parentId,
    typeFilters: search.typeFilters,
    propertyFilters: sqlFilters,
    // The SQL day span narrows a range to its window; the exact bounds are
    // settled by `matchesResidualFilters` over what is left.
    propertyRanges: search.rangeFilters,
    requiredKeys: residualFilters.map((filter) => filter.key),
    dateWindows: search.dateWindows,
  });
  const where = sql.join(conditions, sql` AND `);

  type Row = Omit<RawResult, "createdAt" | "updatedAt"> & {
    createdAt: string | number;
    updatedAt: string | number;
  };
  const toRaw = (row: Row): RawResult => ({
    ...row,
    createdAt: storedSecondsToDate(row.createdAt),
    updatedAt: storedSecondsToDate(row.updatedAt),
  });

  const documentSelect = sql`
    SELECT
      d.id,
      d.type,
      d.created_by as userId,
      d.parent_id as parentId,
      d.created_at as createdAt,
      d.updated_at as updatedAt,
      0 as rank,
      substr(d.content, 1, 200) as snippet
    FROM document d
    WHERE ${where}
    ORDER BY d.updated_at DESC, d.id
  `;

  let documents: RawResult[];
  let documentTotal: number;
  let page: PageData;

  if (settledHere) {
    // Only the properties the in-memory rule reads, so settling a wide
    // candidate set does not pull every document's full property blobs.
    const neededKeys = [
      ...new Set(
        [...search.rangeFilters, ...residualFilters].map((filter) =>
          canonicalPropertyKey(filter.key),
        ),
      ),
    ];
    const keyFilter =
      neededKeys.length === 0
        ? sql`1 = 0`
        : sql`${PROPERTY_KEY_SQL} IN (${sql.join(
            neededKeys.map((key) => sql`${key}`),
            sql`, `,
          )})`;

    const candidates = await s.db.all<
      Row & { key: string | null; value: string | null }
    >(sql`
      SELECT
        d.id,
        d.type,
        d.created_by as userId,
        d.parent_id as parentId,
        d.created_at as createdAt,
        d.updated_at as updatedAt,
        0 as rank,
        substr(d.content, 1, 200) as snippet,
        p.key,
        p.value
      FROM document d
      LEFT JOIN property p INDEXED BY property_document_id_key_unique
        ON p.document_id = d.id AND ${keyFilter}
      WHERE ${where}
      ORDER BY d.updated_at DESC, d.id
    `);

    const ordered: string[] = [];
    const byDocument = new Map<string, RawResult>();
    const propertiesByDocument = new Map<string, { key: string; value: string }[]>();
    for (const candidate of candidates) {
      const { key, value, ...row } = candidate;
      if (!byDocument.has(candidate.id)) {
        byDocument.set(candidate.id, toRaw(row));
        ordered.push(candidate.id);
      }
      if (key !== null) {
        const rows = propertiesByDocument.get(candidate.id) ?? [];
        rows.push({ key, value: value ?? "" });
        propertiesByDocument.set(candidate.id, rows);
      }
    }

    const candidateProperties = new Map(
      [...propertiesByDocument].map(([id, rows]) => [id, toDocumentProperties(rows)]),
    );
    const settled = ordered.filter((id) =>
      matchesResidualFilters(candidateProperties.get(id) ?? {}),
    );
    documentTotal = settled.length;
    const pageIds = settled.slice(startIndex, startIndex + limit);
    page = await readPageData(s, pageIds);
    documents = pageIds.map((id) => {
      const row = byDocument.get(id);
      if (!row) throw new Error(`Settled document ${id} is missing its row`);
      return row;
    });
  } else {
    if (includeFiles) {
      const [counted] = await s.db.all<{ total: number }>(
        sql`SELECT count(*) as total FROM document d WHERE ${where}`,
      );
      documentTotal = Number(counted?.total ?? 0);
      documents =
        startIndex < documentTotal
          ? (
              await s.db.all<Row>(
                sql`${documentSelect} LIMIT ${limit} OFFSET ${startIndex}`,
              )
            ).map(toRaw)
          : [];
    } else {
      // One row past the page says whether a next page exists, without a
      // second count query over the same conditions.
      const rows = await s.db.all<Row>(
        sql`${documentSelect} LIMIT ${limit + 1} OFFSET ${startIndex}`,
      );
      documents = rows.slice(0, limit).map(toRaw);
      documentTotal = startIndex + rows.length;
    }
    page = await readPageData(
      s,
      documents.map((row) => row.id),
    );
  }

  const files = includeFiles ? await filterFiles(s, search) : [];
  const filesStart = Math.max(0, startIndex - documentTotal);
  // Without files, `documentTotal` includes the one row read past the page,
  // which is exactly what tells the caller a next cursor exists.
  const total = includeFiles ? documentTotal + files.length : documentTotal;
  return {
    rows: [
      ...documents,
      ...files.slice(filesStart, filesStart + limit - documents.length),
    ],
    total,
    page,
  };
}

/** The files a filter-only search returns, after the documents. */
async function filterFiles(s: SpaceStore, search: FilterSearch): Promise<RawResult[]> {
  // A file has no parent, so a parent filter leaves none.
  if (search.excludeFiles || search.parentId !== undefined) return [];
  // A file's only properties are its title and MIME type (see
  // `fileRowToDocument`), so a filter on anything else leaves no file either.
  const fileProperties = new Set(["title", "mimetype"]);
  const unfilterable = [...search.propertyFilters, ...search.rangeFilters].some(
    (filter) => !fileProperties.has(canonicalPropertyKey(filter.key)),
  );
  if (unfilterable) return [];
  const rows = await many(
    s.db
      .select({
        path: fileTable.path,
        documentId: fileTable.documentId,
        originalName: fileTable.originalName,
        mimeType: fileTable.mimeType,
        size: fileTable.size,
        url: fileTable.url,
        updatedAt: fileTable.updatedAt,
      })
      .from(fileTable),
  );
  return rows
    .filter(
      (f) =>
        (search.readable === null ||
          f.documentId === null ||
          search.readable.has(f.documentId)) &&
        inDateWindows((f.updatedAt ?? new Date(0)).getTime(), search.dateWindows) &&
        search.matchesFilters(fileRowToDocument(f).properties, "file"),
    )
    .map((f) => ({
      id: f.path,
      type: "file",
      userId: "",
      parentId: null,
      createdAt: f.updatedAt ?? new Date(0),
      updatedAt: f.updatedAt ?? new Date(0),
      rank: 0,
      snippet: "",
      file: f,
    }));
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
  const { limit = 20, cursor, filters = [], parentId, strict = false } = options;
  const hasQuery = query.trim().length > 0;
  const hasFilters = filters.length > 0 || parentId !== undefined;

  if ((!hasQuery && !hasFilters) || docIds?.length === 0) {
    return { results: [], nextCursor: null };
  }

  const valueFilters = filters.filter(
    (f): f is PropertyValueFilter => !isPropertyRangeFilter(f),
  );
  const rangeFilters = filters.filter(isPropertyRangeFilter).map((filter) => ({
    key: filter.key,
    from: parseFilterBound(filter.from, -Infinity),
    before: parseFilterBound(filter.before, Infinity),
  }));
  const typeFilters = valueFilters.filter((f) => f.key === DOCUMENT_TYPE_FILTER_KEY);
  const dateFilters = valueFilters.filter((f) => f.key === DATE_FILTER_KEY);
  const propertyFilters = valueFilters.filter(
    (f) => f.key !== DOCUMENT_TYPE_FILTER_KEY && f.key !== DATE_FILTER_KEY,
  );

  const matchesPropertyFilters = (
    properties: DocumentProperties,
    valueFiltersToCheck: PropertyValueFilter[],
    rangesToCheck: typeof rangeFilters,
  ): boolean => {
    for (const filter of valueFiltersToCheck) {
      // Own keys only: `filter.key` comes straight from the request, so a filter
      // on `toString` would otherwise read `Object.prototype.toString` and throw
      // `value.toLowerCase is not a function` below.
      const propValue = readDocumentProperty(properties, filter.key);
      if (filter.value === null) {
        if (
          propValue === undefined ||
          propValue === "" ||
          (Array.isArray(propValue) && propValue.length === 0)
        ) {
          return false;
        }
      } else {
        if (propValue === undefined) return false;
        const values = Array.isArray(propValue) ? propValue : [propValue];
        const expected = filter.value.toLowerCase();
        if (!values.some((value) => value.toLowerCase() === expected)) {
          return false;
        }
      }
    }
    for (const filter of rangesToCheck) {
      const propValue = readDocumentProperty(properties, filter.key);
      const values = propValue === undefined ? [] : [propValue].flat();
      const inRange = values.some((value) => {
        const time = parseFilterDate(value);
        return time !== null && time >= filter.from && time < filter.before;
      });
      if (!inRange) return false;
    }
    return true;
  };

  const matchesFilters = (
    properties: DocumentProperties,
    docType: string | null,
  ): boolean => {
    for (const filter of typeFilters) {
      const normalizedType = docType || "document";
      if (filter.value === null) {
        continue;
      }
      if (normalizedType.toLowerCase() !== filter.value.toLowerCase()) {
        return false;
      }
    }
    return matchesPropertyFilters(properties, propertyFilters, rangeFilters);
  };

  // SQL already decided type and comparable-value filters; these are what it
  // deliberately leaves to memory.
  const residualValueFilters = propertyFilters.filter(
    (filter) => !isSqlComparable(filter),
  );
  const matchesResidualFilters = (properties: DocumentProperties): boolean =>
    matchesPropertyFilters(properties, residualValueFilters, rangeFilters);

  // A Set: a space can have tens of thousands of documents, and `includes` per row is quadratic.
  const readable = docIds === null ? null : new Set(docIds);
  const now = new Date();
  const dateWindows = dateFilters.flatMap((filter) => {
    const window = dateFilterWindow(filter.value, now);
    return window ? [window] : [];
  });
  const excludeFiles = typeFilters.some((f) => f.value !== null && f.value !== "file");

  if (!hasQuery) {
    const startIndex = cursor ? (decodeSearchCursor(cursor)?.index ?? 0) : 0;
    const { rows, total, page } = await searchByFilters(s, {
      readable,
      startIndex,
      limit,
      parentId,
      typeFilters,
      propertyFilters,
      rangeFilters,
      dateWindows,
      matchesFilters,
      matchesResidualFilters,
      excludeFiles,
    });
    return {
      results: await toSearchResults(s, rows, page),
      nextCursor:
        startIndex + limit < total ? encodeSearchCursor(startIndex + limit) : null,
    };
  }

  // The vector and the rows are independent; embedding is native compute.
  const [candidates, queryEmbedding] = await Promise.all([
    s.db.all<{
      id: string;
      slug: string;
      type: string | null;
      title: string | null;
      scoringText: string;
      searchEmbedding: string | null;
      searchEmbeddingModel: string | null;
      userId: string;
      parentId: string | null;
      currentRev: number;
      changeSeq: number;
      publishedRev: number | null;
      readonly: boolean;
      archived: boolean;
      createdAt: string | number;
      updatedAt: string | number;
    }>(sql`
      SELECT
        d.id,
        d.slug,
        d.type,
        title.value as title,
        substr(coalesce(d.search_text, d.content), 1, ${SCORING_TEXT_LIMIT}) as scoringText,
        d.search_embedding as searchEmbedding,
        d.search_embedding_model as searchEmbeddingModel,
        d.created_by as userId,
        d.parent_id as parentId,
        d.current_rev as currentRev,
        d.change_seq as changeSeq,
        d.published_rev as publishedRev,
        d.readonly as readonly,
        d.archived as archived,
        d.created_at as createdAt,
        d.updated_at as updatedAt
      FROM document d
      LEFT JOIN property title ON title.document_id = d.id AND title.key = 'title'
      WHERE ${nonArchivedColumnCondition("d.archived")}
    `),
    options.queryEmbedding === undefined
      ? embedSearchQuery(s.platform, query)
      : options.queryEmbedding,
  ]);

  const ranked = await rankSearchCandidates(
    s.platform,
    query,
    queryEmbedding,
    candidates.map((candidate) => ({
      ...candidate,
      title: candidate.title
        ? propertyValueToText(parseStoredPropertyValue(candidate.title))
        : "",
    })),
    { strict },
  );

  const allRawResults: RawResult[] = ranked.map(({ candidate, rank, snippet }) => ({
    id: candidate.id,
    type: candidate.type,
    userId: candidate.userId,
    parentId: candidate.parentId,
    createdAt: storedSecondsToDate(candidate.createdAt),
    updatedAt: storedSecondsToDate(candidate.updatedAt),
    rank,
    snippet,
  }));

  if (!excludeFiles) {
    // Extracted text is as uncapped as a document body, and only ranking reads it.
    const indexedFiles = await many(
      s.db
        .select({
          path: fileTable.path,
          documentId: fileTable.documentId,
          originalName: fileTable.originalName,
          mimeType: fileTable.mimeType,
          size: fileTable.size,
          width: fileTable.width,
          height: fileTable.height,
          url: fileTable.url,
          updatedAt: fileTable.updatedAt,
          extractedText: sql<
            string | null
          >`substr(${fileTable.extractedText}, 1, ${SCORING_TEXT_LIMIT})`,
        })
        .from(fileTable),
    );

    for (const f of indexedFiles) {
      const match = rankKeywordMatch(
        query,
        [f.originalName, f.extractedText].filter(Boolean).join("\n"),
        { strict },
      );
      if (!match) continue;
      allRawResults.push({
        id: f.path,
        type: "file",
        userId: "",
        parentId: null,
        createdAt: f.updatedAt ?? new Date(0),
        updatedAt: f.updatedAt ?? new Date(0),
        rank: match.rank,
        snippet: match.snippet,
        file: f,
      });
    }

    allRawResults.sort((a, b) => a.rank - b.rank);
  }

  let accessibleResults =
    readable === null
      ? allRawResults
      : allRawResults.filter((r) =>
          r.file
            ? r.file.documentId === null || readable.has(r.file.documentId)
            : readable.has(r.id),
        );

  if (parentId !== undefined) {
    accessibleResults = accessibleResults.filter((r) => r.parentId === parentId);
  }

  if (dateWindows.length > 0) {
    accessibleResults = accessibleResults.filter((r) =>
      inDateWindows(r.updatedAt.getTime(), dateWindows),
    );
  }

  const hasPropertyOrTypeFilters =
    typeFilters.length > 0 || propertyFilters.length > 0 || rangeFilters.length > 0;
  if (hasPropertyOrTypeFilters && accessibleResults.length > 0) {
    const filteredResults: typeof accessibleResults = [];
    // The type is a column of the row; only property filters need the properties.
    const needsProperties = propertyFilters.length > 0 || rangeFilters.length > 0;
    const propertiesByDocument = needsProperties
      ? await readProperties(
          s,
          accessibleResults.filter((row) => !row.file).map((row) => row.id),
        )
      : new Map<string, DocumentProperties>();

    for (const row of accessibleResults) {
      if (row.file) {
        if (matchesFilters(fileRowToDocument(row.file).properties, "file")) {
          filteredResults.push(row);
        }
        continue;
      }

      if (matchesFilters(propertiesByDocument.get(row.id) ?? {}, row.type)) {
        filteredResults.push(row);
      }
    }

    accessibleResults = filteredResults;
  }

  const total = accessibleResults.length;
  const startIndex = cursor ? (decodeSearchCursor(cursor)?.index ?? 0) : 0;

  return {
    results: await toSearchResults(
      s,
      accessibleResults.slice(startIndex, startIndex + limit),
    ),
    nextCursor:
      startIndex + limit < total ? encodeSearchCursor(startIndex + limit) : null,
  };
}

/** Reads what a page of rows needs — properties and the document rows — and shapes the results. */
async function toSearchResults(
  s: SpaceStore,
  rawResults: RawResult[],
  /** The page's document rows and properties, when the caller already read them. */
  knownPage?: PageData,
): Promise<SearchResult[]> {
  const results: SearchResult[] = [];
  const pageDocumentIds = rawResults.filter((row) => !row.file).map((row) => row.id);
  const page = knownPage ?? (await readPageData(s, pageDocumentIds));

  for (const row of rawResults) {
    if (row.file) {
      results.push({
        ...fileRowToDocument(row.file),
        rank: row.rank,
        snippet: row.snippet,
      });
      continue;
    }

    const properties = page.properties.get(row.id) ?? {};
    const doc = page.documents.get(row.id);

    results.push({
      id: row.id,
      slug: doc?.slug || "",
      type: doc?.type,
      currentRev: doc?.currentRev || 0,
      changeSeq: doc?.changeSeq ?? 0,
      publishedRev: doc?.publishedRev || null,
      properties,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      createdBy: row.userId,
      parentId: doc?.parentId || null,
      rank: row.rank,
      snippet: row.snippet,
      readonly: doc?.readonly || false,
      archived: doc?.archived || false,
    });
  }

  return results;
}
