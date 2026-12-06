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
import {
  assertWritableDocumentPropertyKey,
  type DocumentProperties,
  storedPropertyKey,
} from "#documents/properties.ts";
import { allowsChildDocumentType } from "#documents/types.ts";

export interface StoredDocumentContent {
  documentId: string;
  content: string;
  contentKey: string | null;
}

export type DocumentWriteResult = { ok: true; changeSeq: number } | { ok: false };

type DocumentWriteOutcome<T> =
  | { ok: true; document: T }
  | { ok: false; reason: "missing" | "conflict" };

export interface DocumentWithProperties {
  id: string;
  slug: string;
  type?: string | null;
  content?: string;
  currentRev: number;
  publishedRev: number | null;
  changeSeq: number;
  properties: DocumentProperties;
  propertyTypes?: Record<string, string | null>;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  parentId: string | null;
  readonly: boolean;
  archived: boolean;
  mentionCount?: number;
  locked?: boolean;
  fileUrl?: string;
  fileSize?: number;
}

export type PropertyInit =
  | string
  | string[]
  | number
  | boolean
  | { value: unknown; type?: string | null };

export class InvalidDocumentParentError extends Error {}

interface CreateDocumentOptions {
  properties?: Record<string, PropertyInit>;
  parentId?: string | null;
  type?: string;
  readonly?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

async function assertDocumentCanParent(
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

export type DocumentMeta = Omit<DocumentWithProperties, "content">;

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

export async function getDocument(
  s: SpaceStore,
  id: string,
): Promise<DocumentMeta | null> {
  const row = await invoke<CoreDocumentMeta | null>(s, "documents.get", {
    id,
  });
  return row ? toDocumentMeta(row) : null;
}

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

export async function getDocumentsByIds(
  s: SpaceStore,
  ids: string[],
): Promise<Map<string, DocumentMeta>> {
  const rows = await invoke<Record<string, CoreDocumentMeta>>(s, "documents.getByIds", {
    ids,
  });
  return new Map(Object.entries(rows).map(([id, row]) => [id, toDocumentMeta(row)]));
}

export async function getDocumentContent(
  s: SpaceStore,
  id: string,
): Promise<string | null> {
  return invoke<string | null>(s, "documents.content", { id });
}

export async function getDocumentAuthState(
  s: SpaceStore,
  id: string,
): Promise<{ archived: boolean } | null> {
  const archived = await invoke<boolean | null>(s, "documents.authState", {
    id,
  });
  return archived === null ? null : { archived };
}

export async function documentIsReadonlyById(
  s: SpaceStore,
  id: string,
): Promise<boolean> {
  return invoke<boolean>(s, "documents.isReadonly", { id });
}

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

function encodeListCursor(updatedAt: Date, id: string): string {
  return encodeSeekCursor(updatedAt.getTime(), id);
}

function decodeListCursor(cursor: string): { updatedAt: Date; id: string } | null {
  const pos = decodeSeekCursor(cursor, "string");
  if (!pos) return null;
  return { updatedAt: new Date(pos.t), id: pos.id as string };
}

interface DocumentSort {
  key: string;
  order: "asc" | "desc";
}

export async function listDocuments(
  s: SpaceStore,
  options: {
    limit?: number;
    type?: string;
    excludeType?: string;
    viewer: AclViewer | null;
    cursor?: string;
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

interface BreadcrumbItem {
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
