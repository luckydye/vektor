import {
  type AclViewer,
  needsDocumentFilter,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { filterReadableResources, listAccessibleResources } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { decodeSeekCursor, encodeSeekCursor } from "#db/cursor.ts";
import { document } from "#db/schema/space.ts";
import {
  assertWritableDocumentPropertyKey,
  type DocumentProperties,
  storedPropertyKey,
} from "#documents/properties.ts";
import { allowsChildDocumentType } from "#documents/types.ts";
import type { DocumentWriteOutcome, DocumentWriteResult } from "./changeSeq.ts";
import type { StoredDocumentContent } from "./documentContent.ts";

export interface DocumentWithProperties {
  id: string;
  slug: string;
  type?: string | null;
  content?: string;
  currentRev: number;
  publishedRev: number | null;
  changeSeq: number;
  properties: DocumentProperties;
  /** Individual property types, populated by document reads. */
  propertyTypes?: Record<string, string | null>;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  parentId: string | null;
  readonly: boolean;
  archived: boolean;
  mentionCount?: number;
  locked?: boolean;
  /** Set for file-table entries — use this URL instead of the doc route */
  fileUrl?: string;
  /** Set for file-table entries: the stored size in bytes, where it is known */
  fileSize?: number;
}

export async function generateUniqueSlug(
  s: SpaceStore,
  baseTitle: string,
  excludeDocumentId?: string,
): Promise<string> {
  return invoke<string>(s, "documents.generateUniqueSlug", {
    title: baseTitle,
    excludeId: excludeDocumentId,
  });
}

export type PropertyInit =
  | string
  | string[]
  | number
  | boolean
  | { value: unknown; type?: string | null };

export class InvalidDocumentParentError extends Error {}

export interface CreateDocumentOptions {
  properties?: Record<string, PropertyInit>;
  parentId?: string | null;
  type?: string;
  readonly?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Enforce the generic parent document's child-type policy before creating or
 * reparenting a document.
 */
export async function assertDocumentCanParent(
  s: SpaceStore,
  parentId: string,
  childType: string | null | undefined,
): Promise<void> {
  const parent = await invoke<CoreDocumentMeta | null>(s, "documents.get", {
    id: parentId,
  });
  if (!parent) throw new InvalidDocumentParentError("Parent document not found");
  if (!allowsChildDocumentType(parent.type, childType)) {
    throw new InvalidDocumentParentError(
      "This document cannot contain documents of this type",
    );
  }
}

export async function createDocument(
  s: SpaceStore,
  createdBy: string,
  slug: string,
  stored: StoredDocumentContent,
  options: CreateDocumentOptions = {},
): Promise<DocumentWithProperties> {
  const { properties: initialProperties, parentId, type } = options;
  if (parentId) await assertDocumentCanParent(s, parentId, type);
  // Every key up front, before the document row exists: the property inserts
  // below are not in one transaction with it, so rejecting halfway would leave a
  // document behind that the caller was told was never created.
  for (const key of Object.keys(initialProperties ?? {})) {
    assertWritableDocumentPropertyKey(storedPropertyKey(key));
  }

  const created = await invoke<CoreDocumentWithProperties>(
    s,
    "documents.create",
    {
      slug,
      stored: {
        documentId: stored.documentId,
        content: stored.content,
        contentKey: stored.contentKey,
      },
      properties: initialProperties,
      parentId,
      type,
      readonly: options.readonly,
      createdAt: options.createdAt,
      updatedAt: options.updatedAt,
    },
    { userId: createdBy },
  );
  return toDocumentWithProperties(created);
}

/** Document fields excluding its content. */
export type DocumentMeta = Omit<DocumentWithProperties, "content">;

/** The columns every metadata read selects: everything but the content and the search index. */
export const documentMetaColumns = {
  id: document.id,
  slug: document.slug,
  type: document.type,
  currentRev: document.currentRev,
  publishedRev: document.publishedRev,
  changeSeq: document.changeSeq,
  parentId: document.parentId,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
  createdBy: document.createdBy,
  readonly: document.readonly,
  archived: document.archived,
};

export type DocumentMetaRow = Pick<
  typeof document.$inferSelect,
  keyof typeof documentMetaColumns
>;

type CoreDocumentMeta = Omit<DocumentMeta, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

type CoreDocumentWithProperties = Omit<
  DocumentWithProperties,
  "createdAt" | "updatedAt"
> & {
  createdAt: number;
  updatedAt: number;
};

type CoreDocumentListing = {
  documents: CoreDocumentMeta[];
  total: number;
  nextCursor: string | null;
};

type CoreWriteOutcome<T> =
  | { ok: true; document: T }
  | { ok: false; reason: "missing" | "conflict" };

function toDocumentMeta(row: CoreDocumentMeta): DocumentMeta {
  return {
    ...row,
    type: row.type ?? null,
    parentId: row.parentId ?? null,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

function toDocumentWithProperties(
  row: CoreDocumentWithProperties,
): DocumentWithProperties {
  return {
    ...row,
    type: row.type ?? null,
    parentId: row.parentId ?? null,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

function toDocumentListing(listing: CoreDocumentListing): {
  documents: DocumentMeta[];
  total: number;
  nextCursor: string | null;
} {
  return {
    documents: listing.documents.map(toDocumentMeta),
    total: listing.total,
    nextCursor: listing.nextCursor,
  };
}

/**
 * The ids a document listing must be narrowed to for `viewer`, or `undefined`
 * when the viewer's space role already reaches every document.
 */
async function readableDocumentIds(
  s: SpaceStore,
  viewer: AclViewer | null,
): Promise<string[] | undefined> {
  if (!needsDocumentFilter(viewer)) return undefined;

  const ids =
    viewer.documentScope ??
    (await listAccessibleResources(
      s.platform,
      s.spaceId,
      {
        userId: viewer.userId,
        groups: viewer.userGroups ?? [],
        isInstanceAdmin: false,
      },
      ResourceType.DOCUMENT,
    ));
  if (ids === null) return undefined;

  const readable = await filterReadableResources(
    s.platform,
    s.spaceId,
    ResourceType.DOCUMENT,
    ids,
    viewer,
  );
  return [...readable];
}

/** Loads a document's metadata; callers that need the body call `getDocumentContent`. */
export async function getDocument(
  s: SpaceStore,
  id: string,
): Promise<DocumentMeta | null> {
  const row = await invoke<CoreDocumentMeta | null>(s, "documents.get", {
    id,
  });
  return row ? toDocumentMeta(row) : null;
}

/** The document carrying this property key and value, if one does. */
export async function findDocumentByProperty(
  s: SpaceStore,
  key: string,
  value: string,
): Promise<DocumentMeta | null> {
  const row = await invoke<CoreDocumentMeta | null>(s, "documents.findByProperty", {
    key,
    value,
  });
  return row ? toDocumentMeta(row) : null;
}

/**
 * `getDocument` for many ids: one query instead of two per document.
 *
 * For callers that resolve a list of references — a page of workflow runs, an
 * activity log — where the metadata is wanted and the bodies are not.
 */
export async function getDocumentsByIds(
  s: SpaceStore,
  ids: string[],
): Promise<Map<string, DocumentMeta>> {
  const rows = await invoke<Record<string, CoreDocumentMeta>>(s, "documents.getByIds", {
    ids,
  });
  return new Map(Object.entries(rows).map(([id, row]) => [id, toDocumentMeta(row)]));
}

/** Loads only a document's content. Pair with `getDocument` when both metadata and body are needed. */
export async function getDocumentContent(
  s: SpaceStore,
  id: string,
): Promise<string | null> {
  return invoke<string | null>(s, "documents.content", { id });
}

/**
 * What an auth check needs about a document: that it exists, and whether it is
 * archived (which raises the role required to reach it). Null when there is no
 * such document.
 */
export async function getDocumentAuthState(
  s: SpaceStore,
  id: string,
): Promise<{ archived: boolean } | null> {
  const archived = await invoke<boolean | null>(s, "documents.authState", {
    id,
  });
  return archived === null ? null : { archived };
}

/** Checks the readonly verdict without loading document content or properties. */
export async function documentIsReadonlyById(
  s: SpaceStore,
  id: string,
): Promise<boolean> {
  return invoke<boolean>(s, "documents.isReadonly", { id });
}

/** `getDocument` by slug: metadata only, like it. */
export async function getDocumentBySlug(
  s: SpaceStore,
  slug: string,
): Promise<DocumentMeta | null> {
  const row = await invoke<CoreDocumentMeta | null>(s, "documents.getBySlug", { slug });
  return row ? toDocumentMeta(row) : null;
}

export async function updateDocument(
  s: SpaceStore,
  id: string,
  content: string,
  type?: string | null,
  expected?: number[],
): Promise<DocumentWriteOutcome<DocumentWithProperties>> {
  const outcome = await invoke<CoreWriteOutcome<CoreDocumentWithProperties>>(
    s,
    "documents.update",
    { id, content, documentType: type, expected },
  );
  return outcome.ok
    ? { ok: true, document: toDocumentWithProperties(outcome.document) }
    : outcome;
}

export async function archiveDocument(
  s: SpaceStore,
  id: string,
  userId?: string,
  expected?: number[],
): Promise<DocumentWriteResult> {
  return invoke<DocumentWriteResult>(
    s,
    "documents.archive",
    { id, expected },
    userId ? { userId } : undefined,
  );
}

/**
 * Clearing `archived` is all a restore has to do: the grants were never revoked,
 * only outranked while the document sat in the trash, so the shares come back.
 */
export async function restoreDocument(
  s: SpaceStore,
  id: string,
  userId?: string,
  expected?: number[],
): Promise<DocumentWriteResult> {
  return invoke<DocumentWriteResult>(
    s,
    "documents.restore",
    { id, expected },
    userId ? { userId } : undefined,
  );
}

export async function deleteDocument(
  s: SpaceStore,
  id: string,
  userId?: string,
  expected?: number[],
): Promise<boolean> {
  return invoke<boolean>(
    s,
    "documents.delete",
    { id, expected },
    userId ? { userId } : undefined,
  );
}

// Cursor encodes the (updatedAt, id) position of the last returned document.
export function encodeListCursor(updatedAt: Date, id: string): string {
  return encodeSeekCursor(updatedAt.getTime(), id);
}

export function decodeListCursor(cursor: string): { updatedAt: Date; id: string } | null {
  const pos = decodeSeekCursor(cursor, "string");
  if (!pos) return null;
  return { updatedAt: new Date(pos.t), id: pos.id as string };
}

export interface DocumentSort {
  /** Property key, matched case-insensitively like columns merge their keys. */
  key: string;
  order: "asc" | "desc";
}

export async function listDocuments(
  s: SpaceStore,
  options: {
    limit?: number;
    type?: string;
    /** Leave out documents of this type, e.g. "record" (database rows). */
    excludeType?: string;
    /** Required: pass null only where the caller has already authorised. */
    viewer: AclViewer | null;
    cursor?: string;
    /**
     * Append the space's uploaded files, as pseudo-documents, to the first
     * page. Opt-in: the file index is unpaginated — it ships in full whatever
     * `limit` says — and producing it scans the upload directory. Listings that
     * only want documents must not pay for either.
     */
    includeFiles?: boolean;
  },
): Promise<{
  documents: DocumentMeta[];
  total: number;
  nextCursor: string | null;
}> {
  const { limit, type, excludeType, viewer, cursor, includeFiles = false } = options;
  const readable = await readableDocumentIds(s, viewer);

  const listing = await invoke<CoreDocumentListing>(s, "documents.list", {
    limit,
    documentType: type,
    excludeType,
    readable,
    countTotal: viewer !== null,
    cursor,
    includeFiles,
  });
  return toDocumentListing(listing);
}

export async function listArchivedDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
  options?: { limit?: number; cursor?: string },
): Promise<{ documents: DocumentMeta[]; nextCursor: string | null }> {
  // Reading an archived document takes `editor`, and unlike a live listing a
  // per-document grant below it can take access away from a space-wide role, so
  // the filter has to see every archived id before the page is cut.
  const all = await invoke<CoreDocumentListing>(s, "documents.listArchived", {
    limit: Number.MAX_SAFE_INTEGER,
  });
  let docs = all.documents.map(toDocumentMeta);

  if (viewer) {
    const readable = await filterReadableResources(
      s.platform,
      s.spaceId,
      ResourceType.DOCUMENT,
      docs.map((doc) => doc.id),
      viewer,
      Permission.EDITOR,
    );
    docs = docs.filter((doc) => readable.has(doc.id));
  }

  const limit = options?.limit ?? 50;
  let start = 0;
  const pos = options?.cursor ? decodeListCursor(options.cursor) : null;
  if (pos) {
    const idx = docs.findIndex(
      (doc) =>
        doc.updatedAt < pos.updatedAt ||
        (doc.updatedAt.getTime() === pos.updatedAt.getTime() && doc.id < pos.id),
    );
    start = idx === -1 ? docs.length : idx;
  }

  const page = docs.slice(start, start + limit);
  const last = page[page.length - 1];
  const nextCursor =
    start + limit < docs.length && last
      ? encodeListCursor(last.updatedAt, last.id)
      : null;
  return { documents: page, nextCursor };
}

/**
 * The pinned documents in a space — those carrying `properties.pinned === "true"`.
 * Small and manually curated, so unlike `listArchivedDocuments` this has no
 * pagination; it's read in full every time.
 */
export async function listPinnedDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
): Promise<DocumentMeta[]> {
  const readable = await readableDocumentIds(s, viewer);
  const docs = await invoke<CoreDocumentMeta[]>(s, "documents.listPinned", {
    readable,
  });
  return docs.map(toDocumentMeta);
}

/**
 * Cache for mention counts
 * Key format: `${documentId}:${publishedRev}:${userEmail}`
 */
const mentionCountCache = new Map<string, number>();

/**
 * Invalidate mention count cache for a specific document
 */
export function invalidateMentionCache(documentId: string) {
  const keysToDelete: string[] = [];
  for (const key of mentionCountCache.keys()) {
    if (key.startsWith(`${documentId}:`)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    mentionCountCache.delete(key);
  }
}

/**
 * List documents for multiple categories in one pass.
 * For each category slug, includes documents directly in that category plus all descendants, except records.
 *
 * Returns a `Map`, not a `Record`: the slugs come straight off the query string,
 * and `result["__proto__"] = docs` on an object literal reassigns the prototype
 * instead of storing the bucket — the slug then vanishes from `Object.entries`
 * and the caller reads `Object.prototype` back in its place, which is not an
 * array and so 500s the whole listing.
 */
export async function listAllDocumentsByCategories(
  s: SpaceStore,
  categorySlugs: string[],
  viewer: AclViewer | null,
  userEmail?: string,
): Promise<Map<string, DocumentMeta[]>> {
  const readable = await readableDocumentIds(s, viewer);
  const entries = await invoke<Array<[string, CoreDocumentMeta[]]>>(
    s,
    "documents.allByCategories",
    { categorySlugs, readable, userEmail },
  );
  return new Map(entries.map(([slug, docs]) => [slug, docs.map(toDocumentMeta)]));
}

export async function setDocumentParent(
  s: SpaceStore,
  documentId: string,
  parentId: string | null,
  expected?: number[],
): Promise<{
  documentId: string;
  previousParentId: string | null;
  parentId: string | null;
  changeSeq: number;
} | null> {
  try {
    return await invoke<{
      documentId: string;
      previousParentId: string | null;
      parentId: string | null;
      changeSeq: number;
    } | null>(s, "documents.setParent", {
      id: documentId,
      parentId,
      expected,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("invalid:")) {
      throw new InvalidDocumentParentError(message.slice("invalid:".length).trim());
    }
    throw error;
  }
}

export async function getDocumentChildren(
  s: SpaceStore,
  parentId: string,
  viewer: AclViewer | null,
  options: { limit?: number; cursor?: string; sort?: DocumentSort } = {},
): Promise<{
  documents: DocumentMeta[];
  total: number;
  nextCursor: string | null;
}> {
  const { limit, cursor, sort } = options;
  const readable = await readableDocumentIds(s, viewer);

  const listing = await invoke<CoreDocumentListing>(s, "documents.children", {
    parentId,
    readable,
    limit,
    cursor,
    sort: sort?.key,
    descending: sort ? sort.order === "desc" : undefined,
  });
  return toDocumentListing(listing);
}

export interface BreadcrumbItem {
  id: string;
  slug: string;
  title: string;
  categorySlug?: string;
}

export async function getDocumentBreadcrumbs(
  s: SpaceStore,
  documentId: string,
): Promise<BreadcrumbItem[]> {
  return invoke<BreadcrumbItem[]>(s, "documents.breadcrumbs", {
    id: documentId,
  });
}
