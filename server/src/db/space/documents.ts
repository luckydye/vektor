import { and, desc, eq, inArray, lt, ne, or, type SQL, sql } from "drizzle-orm";
import {
  type AclViewer,
  needsDocumentFilter,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { filterReadableResources, revokePermission } from "#acl/store.ts";
import { many, one } from "#db/client/query.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { decodeSeekCursor, encodeSeekCursor } from "#db/cursor.ts";
import { createId } from "#db/ids.ts";
import { comment, document, file as fileTable, property } from "#db/schema/space.ts";
import { extractMentionsFromHtml } from "#documents/mentions.ts";
import {
  assertWritableDocumentPropertyKey,
  canonicalPropertyKey,
  type DocumentProperties,
  type DocumentPropertyValue,
  parseStoredPropertyValue,
  propertyValueToScalar,
  propertyValueToText,
  serializePropertyValue,
  serializeTriggerValue,
  storedPropertyKey,
  TRIGGER_PROPERTY_TYPE,
  toDocumentProperties,
  toDocumentPropertiesByDocument,
} from "#documents/properties.ts";
import {
  allowsChildDocumentType,
  documentIsReadonly,
  fallbackDocumentSlug,
  isSerializedDocumentType,
  repositoryDocumentType,
} from "#documents/types.ts";
import { extractFileTextFromBuffer } from "#files/extractText.ts";
import {
  DIMENSION_READABLE_EXTENSIONS,
  readImageDimensions,
} from "#files/imageDimensions.ts";
import { listAllFiles } from "#files/storage.ts";
import { queueTransformPurge } from "#files/transforms.ts";
import { deleteRepositoryObjects } from "#git/repos.ts";
import { appLogger } from "#observability/logger.ts";
import { writeCanvasSnapshot } from "#realtime/canvasEdits.ts";
import { scheduleDocumentSearchRefresh } from "#search/indexing.ts";
import { deleteDocumentSeriesObjects, seriesIdsForDocument } from "#series/catalog.ts";
import { isReservedDocumentSlug, slugify } from "#utils/slug.ts";
import { createAuditLog } from "./auditLogs.ts";
import { parseCanvasSnapshot } from "./canvasSnapshot.ts";
import {
  type DocumentWriteOutcome,
  type DocumentWriteResult,
  deleteDocumentRow,
  documentTreeChanged,
  documentTreeVersion,
  nextChangeSeq,
  propertyKeysChanged,
  touchDocument,
  touchDocuments,
} from "./changeSeq.ts";
import {
  contentColumns,
  deleteDocumentContents,
  readDocumentContent,
  type StoredDocumentContent,
  storeDocumentContent,
} from "./documentContent.ts";
import { nonArchivedDocumentCondition } from "./documentSql.ts";
import { deleteDocumentEmailPreferences } from "./emailNotificationPreferences.ts";
import { filterAccessibleFiles } from "./files.ts";
import { syncPropertyTriggers } from "./propertyTriggers.ts";
import { deleteRevisionSnapshots, getRevisionContent } from "./revisions.ts";
import { fileRowToDocument } from "./search.ts";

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

const archivedDocumentCondition = sql`
  (
    ${document.archived} = 1
    OR ${document.archived} = '1'
    OR ${document.archived} = '1.0'
    OR ${document.archived} = TRUE
  )
`;

export async function generateUniqueSlug(
  s: SpaceStore,
  baseTitle: string,
  excludeDocumentId?: string,
): Promise<string> {
  // A title in a script with no ASCII fold is ordinary user input, so it gets a
  // generated slug rather than a refusal — replaceable by the first title the
  // URL can carry, see `isPlaceholderDocumentSlug`.
  const baseSlug = slugify(baseTitle) || fallbackDocumentSlug(createId("document"));

  const isTaken = async (candidate: string): Promise<boolean> => {
    if (isReservedDocumentSlug(candidate)) return true;
    const condition = excludeDocumentId
      ? and(eq(document.slug, candidate), ne(document.id, excludeDocumentId))
      : eq(document.slug, candidate);
    const existing = await one(
      s.db.select({ id: document.id }).from(document).where(condition),
    );
    return existing !== undefined;
  };

  if (!(await isTaken(baseSlug))) return baseSlug;

  // Collisions are common for placeholder titles ("Untitled" and the like),
  // which every un-named document in the space shares: a space with
  // thousands of them must not resolve one more slug by scanning every
  // counter already taken (one round trip each) or every slug sharing the
  // base (one scan of the whole space). A random suffix needs one indexed
  // lookup per attempt, and collisions within a 10-million-wide range are
  // vanishingly rare even at tens of thousands of documents sharing a base.
  // Digits only, like the counter it replaces, so `isPlaceholderDocumentSlug`
  // still recognizes and strips it.
  const RANDOM_SUFFIX_RANGE = 10_000_000;
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const candidate = `${baseSlug}-${1 + Math.floor(Math.random() * RANDOM_SUFFIX_RANGE)}`;
    if (!(await isTaken(candidate))) return candidate;
  }

  // Reached only if five random attempts in ten million all collided —
  // astronomically unlikely. Time is unique per millisecond, so this can't.
  return `${baseSlug}-${Date.now()}${Math.floor(Math.random() * 1000)}`;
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
  const parent = await one(
    s.db.select({ type: document.type }).from(document).where(eq(document.id, parentId)),
  );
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
  const { properties: initialProperties, parentId, type, readonly = false } = options;
  if (parentId) await assertDocumentCanParent(s, parentId, type);
  // Every key up front, before the document row exists: the property inserts
  // below are not in one transaction with it, so rejecting halfway would leave a
  // document behind that the caller was told was never created.
  for (const key of Object.keys(initialProperties ?? {})) {
    assertWritableDocumentPropertyKey(storedPropertyKey(key));
  }
  const { documentId: id, content } = stored;
  const now = new Date();
  const documentCreatedAt = options.createdAt || now;
  const documentUpdatedAt = options.updatedAt || now;

  // Generate a unique slug if the provided slug already exists
  const uniqueSlug = await generateUniqueSlug(s, slug);

  const changeSeq = await s.tx(async (tx) => {
    const allocated = await nextChangeSeq(tx);
    await tx.db.insert(document).values({
      id,
      slug: uniqueSlug,
      type: type || null,
      ...contentColumns(stored),
      currentRev: 0,
      publishedRev: null,
      changeSeq: allocated,
      createdBy: createdBy,
      parentId: parentId || null,
      archived: false,
      readonly,
      createdAt: documentCreatedAt,
      updatedAt: documentUpdatedAt,
    });
    return allocated;
  });
  documentTreeChanged(s.spaceId);

  const properties = initialProperties || {};
  // A `Map`, materialised once below: the reserved-key guard above already keeps
  // `__proto__` out, but bracket-assigning a user-supplied key into an object
  // literal is the shape of the bug this whole file just stopped repeating.
  const storedProperties = new Map<string, DocumentPropertyValue>();

  const initialEntries = new Map(
    Object.entries(properties).map(([key, raw]) => [
      canonicalPropertyKey(key),
      [storedPropertyKey(key), raw] as const,
    ]),
  );

  for (const [key, raw] of initialEntries.values()) {
    const isWrappedValue =
      typeof raw === "object" && raw !== null && !Array.isArray(raw) && "value" in raw;
    const propValue = isWrappedValue ? raw.value : raw;
    const propType = isWrappedValue ? (raw.type ?? null) : null;
    const storedValue =
      propType === TRIGGER_PROPERTY_TYPE
        ? serializeTriggerValue(key, propValue)
        : serializePropertyValue(propValue);
    storedProperties.set(key, parseStoredPropertyValue(storedValue));
    await s.db.insert(property).values({
      id: createId("property"),
      documentId: id,
      key,
      value: storedValue,
      type: propType,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (storedProperties.size > 0) propertyKeysChanged(s.spaceId);
  await syncPropertyTriggers(s, id, new Set([...initialEntries.keys()]), createdBy);
  scheduleDocumentSearchRefresh(s, id);

  await createAuditLog(s, {
    spaceId: s.spaceId,
    docId: id,
    userId: createdBy,
    event: "create",
    details: { message: "Document created" },
  });

  return {
    id,
    slug: uniqueSlug,
    type: type || null,
    content,
    currentRev: 0,
    publishedRev: null,
    changeSeq,
    properties: Object.fromEntries(storedProperties),
    createdAt: documentCreatedAt,
    updatedAt: documentUpdatedAt,
    createdBy: createdBy,
    parentId: parentId || null,
    readonly,
    archived: false,
  };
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

function toDocumentMeta(
  row: DocumentMetaRow,
  properties: DocumentProperties,
): DocumentMeta {
  return { ...row, parentId: row.parentId || null, properties };
}

/**
 * A document's metadata, properties and property types in one read. The left
 * join is what makes it one round trip rather than two; every document read in
 * the page path was paying for the second.
 */
async function readDocumentById(
  s: SpaceStore,
  id: string,
): Promise<DocumentMeta | null> {
  const rows = await many(
    s.db
      .select({
        document: documentMetaColumns,
        property: { key: property.key, value: property.value, type: property.type },
      })
      .from(document)
      .leftJoin(property, eq(property.documentId, document.id))
      .where(eq(document.id, id)),
  );

  const doc = rows[0]?.document;
  if (!doc) return null;

  const props: { key: string; value: string; type: string | null }[] = [];
  for (const row of rows) {
    if (row.property?.key != null) {
      props.push({
        key: row.property.key,
        value: row.property.value,
        type: row.property.type,
      });
    }
  }

  return {
    ...toDocumentMeta(doc, toDocumentProperties(props)),
    propertyTypes: Object.fromEntries(props.map((row) => [row.key, row.type])),
  };
}

/** Loads a document's metadata; callers that need the body call `getDocumentContent`. */
export async function getDocument(
  s: SpaceStore,
  id: string,
): Promise<DocumentMeta | null> {
  return await readDocumentById(s, id);
}

/** The document carrying this property key and value, if one does. */
export async function findDocumentByProperty(
  s: SpaceStore,
  key: string,
  value: string,
): Promise<DocumentMeta | null> {
  const row = await one(
    s.db
      .select({ documentId: property.documentId })
      .from(property)
      .where(and(eq(property.key, key), eq(property.value, value))),
  );
  return row ? getDocument(s, row.documentId) : null;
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
  const byId = new Map<string, DocumentMeta>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return byId;

  const rows = await many(
    s.db
      .select({
        document: documentMetaColumns,
        property: { key: property.key, value: property.value },
      })
      .from(document)
      .leftJoin(property, eq(property.documentId, document.id))
      .where(inArray(document.id, unique)),
  );

  const docsById = new Map<string, DocumentMetaRow>();
  const propertyRows: { documentId: string; key: string; value: string }[] = [];
  for (const row of rows) {
    if (!docsById.has(row.document.id)) {
      docsById.set(row.document.id, row.document);
    }
    if (row.property?.key != null) {
      propertyRows.push({
        documentId: row.document.id,
        key: row.property.key,
        value: row.property.value,
      });
    }
  }

  const propertiesByDocument = toDocumentPropertiesByDocument(propertyRows);
  for (const [id, doc] of docsById) {
    byId.set(id, toDocumentMeta(doc, propertiesByDocument.get(id) ?? {}));
  }

  return byId;
}

/** Loads only a document's content. Pair with `getDocument` when both metadata and body are needed. */
export async function getDocumentContent(
  s: SpaceStore,
  id: string,
): Promise<string | null> {
  const row = await one(
    s.db
      .select({ content: document.content, contentKey: document.contentKey })
      .from(document)
      .where(eq(document.id, id)),
  );
  return row ? readDocumentContent(s, row) : null;
}

/**
 * What an auth check needs about a document: that it exists, and whether it is
 * archived (which raises the role required to reach it). Null when there is no
 * such document. Selects no content — getDocument here pulled the entire
 * `content` column (tens of MB for large canvases) into memory on every request,
 * which saturated the server under presence/collaboration traffic. `archived`
 * reuses the listings' condition, so a legacy `'1'`/`'1.0'` row counts as one.
 */
export async function getDocumentAuthState(
  s: SpaceStore,
  id: string,
): Promise<{ archived: boolean } | null> {
  const row = await one(
    s.db
      .select({
        id: document.id,
        archived: sql<number>`CASE WHEN ${archivedDocumentCondition} THEN 1 ELSE 0 END`,
      })
      .from(document)
      .where(eq(document.id, id)),
  );
  return row ? { archived: Number(row.archived) === 1 } : null;
}

/** Checks the readonly verdict without loading document content or properties. */
export async function documentIsReadonlyById(
  s: SpaceStore,
  id: string,
): Promise<boolean> {
  const row = await one(
    s.db
      .select({ readonly: document.readonly })
      .from(document)
      .where(eq(document.id, id)),
  );
  return row ? documentIsReadonly(row) : true;
}

/** `getDocument` by slug: metadata only, like it. */
export async function getDocumentBySlug(
  s: SpaceStore,
  slug: string,
): Promise<DocumentMeta | null> {
  const row = await one(
    s.db.select({ id: document.id }).from(document).where(eq(document.slug, slug)),
  );
  return row ? getDocument(s, row.id) : null;
}

export async function updateDocument(
  s: SpaceStore,
  id: string,
  content: string,
  type?: string | null,
  expected?: number[],
): Promise<DocumentWriteOutcome<DocumentWithProperties>> {
  // getDocument is metadata-only — `existing.content` is never read here (the
  // write uses the new `content`), so we avoid loading the old content (tens of
  // MB on large canvases) every save. It supplies the fields echoed back, never
  // the decision to write.
  const existing = await getDocument(s, id);
  if (!existing) {
    return { ok: false, reason: "missing" };
  }

  const now = new Date();
  const nextType = type === undefined ? existing.type : type;
  if ((existing.type === "canvas") !== (nextType === "canvas")) {
    throw new Error("A document cannot change to or from a canvas");
  }
  const canvas = nextType === "canvas";

  const written = await touchDocument(
    s,
    id,
    {
      // A canvas's content is its object store; the snapshot is written as records below.
      ...(canvas ? {} : { content: await storeDocumentContent(s, id, content) }),
      updatedAt: now,
      // Only when it differs: the tree cache keys on writes that change it, and
      // rewriting the same type would look like a change.
      ...(nextType === existing.type ? {} : { type: nextType }),
    },
    expected,
  );
  if (written.ok && canvas) {
    await writeCanvasSnapshot(s.platform, s.spaceId, id, parseCanvasSnapshot(content));
  }
  if (!written.ok) {
    return { ok: false, reason: "conflict" };
  }

  scheduleDocumentSearchRefresh(s, id);

  return {
    ok: true,
    document: {
      id,
      slug: existing.slug,
      content,
      currentRev: existing.currentRev,
      publishedRev: existing.publishedRev,
      changeSeq: written.changeSeq,
      properties: existing.properties,
      createdAt: existing.createdAt,
      updatedAt: now,
      createdBy: existing.createdBy,
      parentId: existing.parentId,
      readonly: existing.readonly,
      type: nextType,
      archived: existing.archived,
    },
  };
}

/**
 * Drop every ACL grant that names this document. Archiving does NOT do this — it
 * raises the role required to reach the document instead, so a restore brings the
 * shares back with it. Only a permanent delete purges the rows.
 */
async function revokeDocumentGrants(
  s: SpaceStore,
  id: string,
  actorUserId?: string,
): Promise<void> {
  await revokePermission(s, ResourceType.DOCUMENT, id, {}, actorUserId);
  await revokePermission(s, ResourceType.DOCUMENT_TREE, id, {}, actorUserId);
}

export async function archiveDocument(
  s: SpaceStore,
  id: string,
  userId?: string,
  expected?: number[],
): Promise<DocumentWriteResult> {
  return s.tx(async (tx) => {
    const written = await touchDocument(
      tx,
      id,
      { archived: true, updatedAt: new Date() },
      expected,
    );
    if (written.ok && userId) {
      await createAuditLog(tx, {
        spaceId: tx.spaceId,
        docId: id,
        userId,
        event: "archive",
        details: { message: "Document archived" },
      });
    }
    return written;
  });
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
  return s.tx(async (tx) => {
    const written = await touchDocument(
      tx,
      id,
      { archived: false, updatedAt: new Date() },
      expected,
    );
    if (written.ok && userId) {
      await createAuditLog(tx, {
        spaceId: tx.spaceId,
        docId: id,
        userId,
        event: "restore",
        details: { message: "Document restored" },
      });
    }
    return written;
  });
}

export async function deleteDocument(
  s: SpaceStore,
  id: string,
  userId?: string,
  expected?: number[],
): Promise<boolean> {
  // Read before the row goes: afterwards nothing says this document was a
  // repository, and its objects would stay in storage forever.
  const existing = await one(
    s.db.select({ type: document.type }).from(document).where(eq(document.id, id)),
  );
  const wasRepository = existing?.type === repositoryDocumentType;
  // Their rows cascade with the document; the objects have to be named first.
  const seriesIds = await seriesIdsForDocument(s, id);

  const storedFiles = await s.tx(async (tx) => {
    // Read before the delete: `file.document_id` cascades and
    // `document.parent_id` nulls out, so afterwards neither is recoverable.
    const files = await many(
      tx.db
        .select({ path: fileTable.path })
        .from(fileTable)
        .where(eq(fileTable.documentId, id)),
    );
    const children = await many(
      tx.db.select({ id: document.id }).from(document).where(eq(document.parentId, id)),
    );

    if (!(await deleteDocumentRow(tx, id, expected))) return null;

    // `parent_id` was just nulled by the cascade.
    await touchDocuments(
      tx,
      children.map((child) => child.id),
      { updatedAt: new Date() },
    );

    if (userId) {
      await createAuditLog(tx, {
        spaceId: tx.spaceId,
        docId: id,
        userId,
        event: "delete",
        details: { message: "Document deleted" },
      });
    }

    // These relationships are encoded rather than relational, so an FK cannot
    // clean them up. Relational child rows cascade from the document delete.
    await deleteDocumentEmailPreferences(tx, id);
    await revokeDocumentGrants(tx, id, userId);
    await tx.db
      .delete(comment)
      .where(and(eq(comment.resourceType, "document"), eq(comment.resourceId, id)));

    return files;
  });

  if (storedFiles === null) return false;

  await deleteDocumentSeriesObjects(s.platform, s.spaceId, seriesIds);
  await deleteRevisionSnapshots(s, id).catch((error) => {
    appLogger.warn("Failed to delete revision snapshots", {
      error,
      spaceId: s.spaceId,
      documentId: id,
    });
  });
  await deleteDocumentContents(s, id).catch((error) => {
    appLogger.warn("Failed to delete document content", {
      error,
      spaceId: s.spaceId,
      documentId: id,
    });
  });
  const storage = s.platform.blobStore;
  if (wasRepository) {
    await deleteRepositoryObjects(s.platform, storage, s.spaceId, id).catch((error) => {
      appLogger.warn("Failed to delete repository objects", {
        error,
        spaceId: s.spaceId,
        documentId: id,
      });
    });
  }
  for (const { path } of storedFiles) {
    try {
      await storage.delete(s.spaceId, path);
    } catch (error) {
      appLogger.warn("Failed to delete document file from storage", {
        error,
        spaceId: s.spaceId,
        documentId: id,
        path,
      });
    }
    queueTransformPurge(s.platform, s.spaceId, path);
  }

  return true;
}

async function syncFileIndex(s: SpaceStore): Promise<void> {
  const storage = s.platform.blobStore;
  const diskFiles = await listAllFiles(storage, s.spaceId);
  if (diskFiles.length === 0) return;

  const indexed = new Map(
    (
      await many(
        s.db
          .select({ path: fileTable.path, size: fileTable.size, width: fileTable.width })
          .from(fileTable),
      )
    ).map((r) => [r.path, r] as const),
  );

  const toIndex = diskFiles.filter((f) => !indexed.has(f.key)).slice(0, 200);

  // Rows indexed before the column existed, filled from the listing just read.
  // Capped like the insert below, so a large space converges over a few calls.
  const toSize = diskFiles.filter((f) => indexed.get(f.key)?.size === null).slice(0, 200);
  for (const { key, size } of toSize) {
    await s.db.update(fileTable).set({ size }).where(eq(fileTable.path, key));
  }

  // The same catch-up for `width`/`height`. Capped far below the rest because
  // this runs inside a file listing and, unlike `size`, the values are not in
  // the listing already — each one costs a read. The rows it fills already
  // render, just without an intrinsic ratio, so this is the one pass here that
  // is pure catch-up and it yields the request rather than converging fast.
  // Restricted to the formats the header parser handles, so an unreadable file
  // is skipped rather than re-fetched on every listing.
  const DIMENSION_BACKFILL_PER_CALL = 25;
  const toDimension = diskFiles
    .filter((f) => {
      const row = indexed.get(f.key);
      if (!row || row.width !== null) return false;
      return DIMENSION_READABLE_EXTENSIONS.has(
        f.key.split(".").pop()?.toLowerCase() ?? "",
      );
    })
    .slice(0, DIMENSION_BACKFILL_PER_CALL);
  for (const { key } of toDimension) {
    const buf = await storage.read(s.spaceId, key);
    const dimensions = buf && readImageDimensions(buf);
    if (!dimensions) continue;
    await s.db
      .update(fileTable)
      .set({ width: dimensions.width, height: dimensions.height })
      .where(eq(fileTable.path, key));
  }

  for (const { key, size, updatedAt } of toIndex) {
    const buf = await storage.read(s.spaceId, key);
    if (!buf) continue;
    const name = key.split("/").pop() ?? key;
    const extracted = extractFileTextFromBuffer(buf, name, undefined);
    const dimensions = readImageDimensions(buf);
    const url = storage.url(s.spaceId, key);
    await s.db
      .insert(fileTable)
      .values({
        path: key,
        documentId: null,
        originalName: name,
        mimeType: null,
        size,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        url,
        updatedAt,
        extractedText: extracted,
      })
      .onConflictDoNothing();
  }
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

/** How many documents match `condition`, for a listing's `total`. */
async function countDocuments(
  s: SpaceStore,
  condition: SQL | undefined,
): Promise<number> {
  const [row] = await many<{ total: number }>(
    s.db.select({ total: sql<number>`count(*)` }).from(document).where(condition),
  );
  return Number(row?.total ?? 0);
}

/**
 * One page of the documents matching `condition` that `viewer` may read, newest
 * first. Only ids and timestamps are read for the whole set; `total` counts it.
 */
async function readableDocumentPage(
  s: SpaceStore,
  condition: SQL | undefined,
  viewer: AclViewer,
  options: { limit?: number; cursor?: string },
): Promise<{ ids: string[]; total: number; nextCursor: string | null }> {
  const all = await many(
    s.db
      .select({ id: document.id, updatedAt: document.updatedAt })
      .from(document)
      .where(condition)
      .orderBy(desc(document.updatedAt), desc(document.id)),
  );
  const readable = await filterReadableResources(
    s.platform,
    s.spaceId,
    ResourceType.DOCUMENT,
    all.map((doc) => doc.id),
    viewer,
  );
  const visible = all.filter((doc) => readable.has(doc.id));

  let start = 0;
  const pos = options.cursor ? decodeListCursor(options.cursor) : null;
  if (pos) {
    const idx = visible.findIndex(
      (doc) =>
        doc.updatedAt < pos.updatedAt ||
        (doc.updatedAt.getTime() === pos.updatedAt.getTime() && doc.id < pos.id),
    );
    start = idx === -1 ? visible.length : idx;
  }
  const pageLimit = options.limit ?? visible.length;
  const page = visible.slice(start, start + pageLimit);
  const last = page[page.length - 1];
  const nextCursor =
    start + pageLimit < visible.length && last
      ? encodeListCursor(last.updatedAt, last.id)
      : null;
  return { ids: page.map((doc) => doc.id), total: visible.length, nextCursor };
}

export interface DocumentSort {
  /** Property key, matched case-insensitively like columns merge their keys. */
  key: string;
  order: "asc" | "desc";
}

const sortCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Like {@link readableDocumentPage}, ordered by a property value instead. Empty
 * values sort last either way; the cursor holds the last row's (value, id).
 */
async function sortedDocumentPage(
  s: SpaceStore,
  condition: SQL | undefined,
  viewer: AclViewer | null,
  options: { limit?: number; cursor?: string; sort: DocumentSort },
): Promise<{ ids: string[]; total: number; nextCursor: string | null }> {
  const key = canonicalPropertyKey(options.sort.key);
  const rows = await many(
    s.db
      .select({ id: document.id, value: property.value })
      .from(document)
      .leftJoin(
        property,
        and(
          eq(property.documentId, document.id),
          key.startsWith("_")
            ? eq(property.key, key)
            : sql`lower(${property.key}) = ${key}`,
        ),
      )
      .where(condition),
  );
  const values = new Map<string, string>();
  for (const row of rows) {
    if (!values.get(row.id)) values.set(row.id, row.value ?? "");
  }

  let ids = [...values.keys()];
  if (viewer) {
    const readable = await filterReadableResources(
      s.platform,
      s.spaceId,
      ResourceType.DOCUMENT,
      ids,
      viewer,
    );
    ids = ids.filter((id) => readable.has(id));
  }

  const direction = options.sort.order === "asc" ? 1 : -1;
  const compare = (
    a: { value: string; id: string },
    b: { value: string; id: string },
  ) => {
    if (!a.value !== !b.value) return a.value ? -1 : 1;
    return (
      direction * sortCollator.compare(a.value, b.value) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  };
  const visible = ids.map((id) => ({ id, value: values.get(id) ?? "" })).sort(compare);

  let start = 0;
  if (options.cursor) {
    const pos = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
    if (typeof pos?.v !== "string" || typeof pos?.id !== "string") {
      throw new Error("Invalid sort cursor");
    }
    const idx = visible.findIndex(
      (row) => compare(row, { value: pos.v, id: pos.id }) > 0,
    );
    start = idx === -1 ? visible.length : idx;
  }
  const pageLimit = options.limit ?? visible.length;
  const page = visible.slice(start, start + pageLimit);
  const last = page[page.length - 1];
  const nextCursor =
    start + pageLimit < visible.length && last
      ? Buffer.from(JSON.stringify({ v: last.value, id: last.id })).toString("base64url")
      : null;
  return { ids: page.map((row) => row.id), total: visible.length, nextCursor };
}

/** Rows for `ids`, in the order of `ids`. */
function inIdOrder<T extends { id: string }>(ids: string[], rows: T[]): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is T => row !== undefined);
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
  const baseCondition = and(
    nonArchivedDocumentCondition,
    type ? eq(document.type, type) : undefined,
    excludeType ? sql`${document.type} IS NOT ${excludeType}` : undefined,
  );

  let docs: DocumentMetaRow[];
  let total = 0;
  let nextCursor: string | null = null;

  if (needsDocumentFilter(viewer)) {
    const page = await readableDocumentPage(s, baseCondition, viewer, { limit, cursor });
    total = page.total;
    nextCursor = page.nextCursor;
    docs = page.ids.length
      ? inIdOrder(
          page.ids,
          await many(
            s.db
              .select(documentMetaColumns)
              .from(document)
              .where(inArray(document.id, page.ids)),
          ),
        )
      : [];
  } else {
    // Keyset pagination: no cursor = first page (no seek condition).
    const pos = cursor ? decodeListCursor(cursor) : null;
    const seekCondition = pos
      ? and(
          baseCondition,
          or(
            lt(document.updatedAt, pos.updatedAt),
            and(sql`${document.updatedAt} = ${pos.updatedAt}`, lt(document.id, pos.id)),
          ),
        )
      : baseCondition;

    const fetchLimit = (limit ?? 50) + 1;
    const rows = await many(
      s.db
        .select(documentMetaColumns)
        .from(document)
        .where(seekCondition)
        .orderBy(desc(document.updatedAt), desc(document.id))
        .limit(fetchLimit),
    );

    if (rows.length === fetchLimit) {
      docs = rows.slice(0, -1);
      const last = docs[docs.length - 1];
      nextCursor = last ? encodeListCursor(last.updatedAt, last.id) : null;
    } else {
      docs = rows;
    }
    total = viewer ? await countDocuments(s, baseCondition) : 0;
  }

  // Fetch properties only for the documents on this page
  const docIds = docs.map((d) => d.id);
  const allProps =
    docIds.length > 0
      ? await many(
          s.db.select().from(property).where(inArray(property.documentId, docIds)),
        )
      : [];

  // Group properties by document ID
  const propsByDocId = toDocumentPropertiesByDocument(allProps);

  // Build results
  const results: DocumentMeta[] = docs.map((doc) => ({
    ...toDocumentMeta(doc, propsByDocId.get(doc.id) || {}),
    type: doc.type || "document",
  }));

  if (type === "file" || (includeFiles && !type)) {
    await syncFileIndex(s).catch(() => {});

    const visibleFiles = await filterAccessibleFiles(
      s.platform,
      s.spaceId,
      await many(s.db.select().from(fileTable).orderBy(desc(fileTable.updatedAt))),
      viewer,
    );

    const fileResults = visibleFiles.map(fileRowToDocument);

    if (type === "file") {
      return { documents: fileResults, total: fileResults.length, nextCursor: null };
    }

    // Only include files on the first page — subsequent cursor pages contain
    // documents only, so files aren't duplicated across pages.
    if (!cursor) {
      results.push(...fileResults);
      total += fileResults.length;
    }
  }

  return { documents: results, total, nextCursor };
}

export async function listArchivedDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
  options?: { limit?: number; cursor?: string },
): Promise<{ documents: DocumentMeta[]; nextCursor: string | null }> {
  let docs = await many(
    s.db
      .select(documentMetaColumns)
      .from(document)
      .where(archivedDocumentCondition)
      .orderBy(desc(document.updatedAt), desc(document.id)),
  );

  // Per-document ACL filtering, mirroring listDocuments: space access alone must
  // not expose archived documents the caller cannot read — at `editor`, which is
  // what reading one takes. Not skipped for a space-wide viewer: a document
  // grant below `editor` does take access away here, unlike at `viewer`.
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

  const archivedIds = docs.map((doc) => doc.id);
  const allProps = archivedIds.length
    ? await many(
        s.db.select().from(property).where(inArray(property.documentId, archivedIds)),
      )
    : [];

  const propsByDocId = toDocumentPropertiesByDocument(allProps);

  const results = docs.map((doc) => toDocumentMeta(doc, propsByDocId.get(doc.id) || {}));

  const limit = options?.limit ?? 50;
  let start = 0;
  if (options?.cursor) {
    const pos = decodeListCursor(options.cursor);
    if (pos) {
      const idx = results.findIndex(
        (d) =>
          d.updatedAt < pos.updatedAt ||
          (d.updatedAt.getTime() === pos.updatedAt.getTime() && d.id < pos.id),
      );
      start = idx === -1 ? results.length : idx;
    }
  }

  const page = results.slice(start, start + limit);
  const last = page[page.length - 1];
  const nextCursor =
    start + limit < results.length && last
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
  const pinnedRows = await many(
    s.db
      .select({ documentId: property.documentId })
      .from(property)
      .where(and(eq(property.key, "pinned"), eq(property.value, "true"))),
  );
  if (pinnedRows.length === 0) return [];

  const byId = await getDocumentsByIds(
    s,
    pinnedRows.map((row) => row.documentId),
  );
  let docs = [...byId.values()].filter((doc) => !doc.archived);

  if (needsDocumentFilter(viewer)) {
    const readable = await filterReadableResources(
      s.platform,
      s.spaceId,
      ResourceType.DOCUMENT,
      docs.map((doc) => doc.id),
      viewer,
    );
    docs = docs.filter((doc) => readable.has(doc.id));
  }

  return docs;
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
 * Count mentions of a specific user email in a document's published revision
 * Results are cached in memory to avoid recomputing on every request
 */
async function countMentionsForUser(
  s: SpaceStore,
  documentId: string,
  userEmail: string,
): Promise<number> {
  const doc = await one(
    s.db
      .select({
        publishedRev: document.publishedRev,
        type: document.type,
      })
      .from(document)
      .where(eq(document.id, documentId)),
  );

  if (!doc?.publishedRev || isSerializedDocumentType(doc.type)) {
    return 0;
  }

  const cacheKey = `${documentId}:${doc.publishedRev}:${userEmail}`;

  const cached = mentionCountCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const html = await getRevisionContent(s, documentId, doc.publishedRev);
  if (html === null) {
    return 0;
  }

  try {
    const mentions = extractMentionsFromHtml(html);
    const count = mentions.filter((m) => m.email === userEmail).length;

    mentionCountCache.set(cacheKey, count);

    return count;
  } catch (error) {
    appLogger.error("Failed to count mentions", { error });
    return 0;
  }
}

/** A live document as the tree walk needs it: id, parent and type, nothing else. */
interface LiveDocumentNode {
  id: string;
  parentId: string | null;
  type: string | null;
}

/**
 * How many spaces keep their document tree in memory. A tree is the one thing a
 * category listing needs from every document, so holding it saves reading tens
 * of thousands of rows per page load; the bound keeps that to a few MB each
 * rather than one per open space.
 */
const MAX_CACHED_TREES = 16;

const liveTreeCache = new Map<string, { version: number; nodes: LiveDocumentNode[] }>();

/**
 * Every live document's id, parent and type, cached until a write changes what
 * the tree walk reads (see {@link documentTreeVersion}). Listing the categories
 * of a large space otherwise reads every document on every page load.
 */
async function liveDocumentNodes(s: SpaceStore): Promise<LiveDocumentNode[]> {
  const version = documentTreeVersion(s.spaceId);
  const cached = liveTreeCache.get(s.spaceId);
  if (cached && cached.version === version) return cached.nodes;

  const nodes = await many<LiveDocumentNode>(
    s.db,
    sql`
      SELECT id, parent_id AS parentId, type FROM document
      WHERE ${nonArchivedDocumentCondition}
    `,
  );
  liveTreeCache.delete(s.spaceId);
  liveTreeCache.set(s.spaceId, { version: documentTreeVersion(s.spaceId), nodes });
  while (liveTreeCache.size > MAX_CACHED_TREES) {
    const oldest = liveTreeCache.keys().next().value as string;
    liveTreeCache.delete(oldest);
  }
  return nodes;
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
  const uniqueSlugs = Array.from(new Set(categorySlugs.filter(Boolean)));
  if (uniqueSlugs.length === 0) {
    return new Map();
  }

  // The tree is walked on ids alone; full rows are read only for what is
  // returned, from the cache when nothing has written since it was filled.
  const nodes = await liveDocumentNodes(s);
  const parentByIdAll = new Map<string, string | null>(
    nodes.map((node) => [node.id, node.parentId || null]),
  );

  const readableIds = needsDocumentFilter(viewer)
    ? await filterReadableResources(
        s.platform,
        s.spaceId,
        ResourceType.DOCUMENT,
        nodes.map((node) => node.id),
        viewer,
      )
    : new Set<string>(nodes.map((node) => node.id));

  const includedIds = new Set<string>(readableIds);
  for (const id of readableIds) {
    let parentId = parentByIdAll.get(id);
    while (parentId && !includedIds.has(parentId)) {
      includedIds.add(parentId);
      parentId = parentByIdAll.get(parentId);
    }
  }

  const slugsByDocId = new Map<string, string[]>();
  const tagRows = await many(
    s.db
      .select({ documentId: property.documentId, value: property.value })
      .from(property)
      .where(inArray(property.key, ["category", "collection"])),
  );
  for (const row of tagRows) {
    if (!includedIds.has(row.documentId)) continue;
    const parsed = parseStoredPropertyValue(row.value);
    const slugs = (Array.isArray(parsed) ? parsed : [parsed]).filter((slug) =>
      uniqueSlugs.includes(slug),
    );
    if (slugs.length === 0) continue;
    slugsByDocId.set(row.documentId, [
      ...(slugsByDocId.get(row.documentId) ?? []),
      ...slugs,
    ]);
  }

  const docIdsBySlug = new Map<string, Set<string>>();
  for (const slug of uniqueSlugs) {
    docIdsBySlug.set(slug, new Set<string>());
  }

  // A document shows under every category tagged on itself or any ancestor, and
  // brings its whole ancestor chain into that bucket so the tree can nest it.
  for (const node of nodes) {
    if (!includedIds.has(node.id)) continue;
    const chain: string[] = [];
    for (let id: string | null | undefined = node.id; id; id = parentByIdAll.get(id)) {
      chain.push(id);
    }

    const slugs = new Set(chain.flatMap((id) => slugsByDocId.get(id) ?? []));
    for (const slug of slugs) {
      const bucket = docIdsBySlug.get(slug);
      if (bucket) for (const id of chain) bucket.add(id);
    }
  }

  // Records are listed by their database, never in the category tree.
  const recordIds = new Set(
    nodes.filter((node) => node.type === "record").map((node) => node.id),
  );
  const resultIds = new Set<string>();
  for (const ids of docIdsBySlug.values()) {
    for (const id of ids) {
      // An archived parent can sit in a chain; only live documents are listed.
      if (parentByIdAll.has(id) && includedIds.has(id) && !recordIds.has(id)) {
        resultIds.add(id);
      }
    }
  }
  const resultIdList = [...resultIds];

  const docs =
    resultIdList.length > 0
      ? await many(
          s.db
            .select(documentMetaColumns)
            .from(document)
            .where(inArray(document.id, resultIdList))
            .orderBy(desc(document.updatedAt), desc(document.id)),
        )
      : [];
  const allProps =
    resultIdList.length > 0
      ? await many(
          s.db.select().from(property).where(inArray(property.documentId, resultIdList)),
        )
      : [];
  const propsByDocId = toDocumentPropertiesByDocument(allProps);

  const results: DocumentMeta[] = docs.map((doc) => ({
    ...toDocumentMeta(doc, propsByDocId.get(doc.id) || {}),
    type: doc.type || "document",
    locked: !readableIds.has(doc.id),
  }));

  const mentionCountByDocId = new Map<string, number>();
  if (userEmail) {
    await Promise.all(
      results
        .filter((doc) => !doc.locked)
        .map(async (doc) => {
          const count = await countMentionsForUser(s, doc.id, userEmail);
          mentionCountByDocId.set(doc.id, count);
        }),
    );
  }

  const result = new Map<string, DocumentMeta[]>();

  for (const slug of uniqueSlugs) {
    const ids = docIdsBySlug.get(slug) || new Set<string>();
    const bucket = results
      .filter((doc) => ids.has(doc.id))
      .map((doc) => {
        const base = doc.locked
          ? {
              ...doc,
              properties: doc.properties.title ? { title: doc.properties.title } : {},
            }
          : doc;
        if (!userEmail || doc.locked) return base;
        return {
          ...base,
          mentionCount: mentionCountByDocId.get(doc.id) || 0,
        };
      });
    result.set(slug, bucket);
  }

  return result;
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
  return s.tx(async (tx) => {
    const existing = await one(
      tx.db
        .select({ parentId: document.parentId, type: document.type })
        .from(document)
        .where(eq(document.id, documentId)),
    );

    if (!existing) throw new InvalidDocumentParentError("Child document not found");
    if (parentId === documentId) {
      throw new InvalidDocumentParentError(
        "Cannot set parent: document cannot be its own parent",
      );
    }

    if (parentId) {
      await assertDocumentCanParent(tx, parentId, existing.type);

      let ancestorId: string | null = parentId;
      const visited = new Set<string>();
      while (ancestorId) {
        if (ancestorId === documentId || visited.has(ancestorId)) {
          throw new InvalidDocumentParentError(
            "Cannot set parent: this would create a document cycle",
          );
        }
        visited.add(ancestorId);

        // Annotated: inferring the row from a query keyed on `ancestorId`, which
        // the next line reassigns from that same row, is circular to TypeScript.
        const currentId: string = ancestorId;
        const ancestor = await one(
          tx.db
            .select({ parentId: document.parentId })
            .from(document)
            .where(eq(document.id, currentId)),
        );
        if (!ancestor) break;
        ancestorId = ancestor.parentId;
      }
    }

    const written = await touchDocument(
      tx,
      documentId,
      { parentId, updatedAt: new Date() },
      expected,
    );
    if (!written.ok) return null;

    return {
      documentId,
      previousParentId: existing.parentId ?? null,
      parentId,
      changeSeq: written.changeSeq,
    };
  });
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
  const baseCondition = and(
    eq(document.parentId, parentId),
    nonArchivedDocumentCondition,
  );

  let docs: DocumentMetaRow[];
  let total: number;
  let nextCursor: string | null = null;

  const filtered = needsDocumentFilter(viewer) ? viewer : null;
  const page = sort
    ? await sortedDocumentPage(s, baseCondition, filtered, { limit, cursor, sort })
    : filtered
      ? await readableDocumentPage(s, baseCondition, filtered, { limit, cursor })
      : null;

  if (page) {
    total = page.total;
    nextCursor = page.nextCursor;
    docs = page.ids.length
      ? inIdOrder(
          page.ids,
          await many(
            s.db
              .select(documentMetaColumns)
              .from(document)
              .where(inArray(document.id, page.ids)),
          ),
        )
      : [];
  } else {
    // A null viewer is a trusted system caller: the same keyset pagination
    // `listDocuments` uses, so a database's own row count never dictates how
    // much a single request has to carry.
    const pos = cursor ? decodeListCursor(cursor) : null;
    const seekCondition = pos
      ? and(
          baseCondition,
          or(
            lt(document.updatedAt, pos.updatedAt),
            and(sql`${document.updatedAt} = ${pos.updatedAt}`, lt(document.id, pos.id)),
          ),
        )
      : baseCondition;

    const fetchLimit = (limit ?? 50) + 1;
    const rows = await many(
      s.db
        .select(documentMetaColumns)
        .from(document)
        .where(seekCondition)
        .orderBy(desc(document.updatedAt), desc(document.id))
        .limit(fetchLimit),
    );

    if (rows.length === fetchLimit) {
      docs = rows.slice(0, -1);
      const last = docs[docs.length - 1];
      nextCursor = last ? encodeListCursor(last.updatedAt, last.id) : null;
    } else {
      docs = rows;
    }
    // Exact only on an unfiltered listing: a page is a page, not a count of
    // everything a keyset scan never has to visit. A cursor mid-walk answers
    // with what it has seen so far, same as `listDocuments`'s own count.
    total = docs.length + (nextCursor ? 1 : 0);
  }

  const childIds = docs.map((d) => d.id);
  const allProps =
    childIds.length > 0
      ? await many(
          s.db.select().from(property).where(inArray(property.documentId, childIds)),
        )
      : [];

  const propsByDocId = toDocumentPropertiesByDocument(allProps);

  const documents = docs.map((doc) =>
    toDocumentMeta(doc, propsByDocId.get(doc.id) ?? {}),
  );

  return { documents, total, nextCursor };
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
  // One query for the whole chain, rather than two per ancestor. The CTE carries
  // only the tree columns, so a cyclic `parent_id` collapses instead of gaining
  // depth forever; the title/category rows are joined in the same statement.
  const rows = await many<{
    id: string;
    slug: string;
    parentId: string | null;
    key: string | null;
    value: string | null;
  }>(
    s.db,
    sql`
      WITH RECURSIVE ancestors(id, slug, parent_id) AS (
        SELECT ${document.id}, ${document.slug}, ${document.parentId}
          FROM ${document} WHERE ${eq(document.id, documentId)}
        UNION
        SELECT d.id, d.slug, d.parent_id
          FROM ${document} d JOIN ancestors a ON d.id = a.parent_id
      )
      SELECT a.id, a.slug, a.parent_id as parentId, p.key, p.value
      FROM ancestors a
      LEFT JOIN ${property} p
        ON p.document_id = a.id AND p.key IN ('title', 'category')
    `,
  );

  const nodes = new Map<
    string,
    { slug: string; parentId: string | null; title?: string; category?: string }
  >();
  for (const row of rows) {
    let node = nodes.get(row.id);
    if (!node) {
      node = { slug: row.slug, parentId: row.parentId };
      nodes.set(row.id, node);
    }
    if (row.key === "title" && row.value !== null) node.title = row.value;
    else if (row.key === "category" && row.value !== null) node.category = row.value;
  }

  const breadcrumbs: BreadcrumbItem[] = [];
  const visited = new Set<string>();
  let currentId: string | null = documentId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node = nodes.get(currentId);
    if (!node) break;

    const title = node.title
      ? propertyValueToText(parseStoredPropertyValue(node.title))
      : "Untitled";
    const categorySlug = node.category
      ? propertyValueToScalar(parseStoredPropertyValue(node.category))
      : undefined;

    breadcrumbs.unshift({
      id: currentId,
      slug: node.slug,
      title,
      ...(categorySlug ? { categorySlug } : {}),
    });
    currentId = node.parentId;
  }

  return breadcrumbs;
}
