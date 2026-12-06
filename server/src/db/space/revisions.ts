import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

export interface Revision {
  id: string;
  documentId: string;
  rev: number;
  slug: string;
  snapshot: Buffer;
  checksum: string;
  parentRev: number | null;
  message: string | null;
  createdAt: Date;
  createdBy: string;
}

export type RevisionKind = "save" | "checkpoint" | "restore";

export interface CreateRevisionOptions {
  message?: string;
  parentRev?: number | null;
  kind?: RevisionKind;
}

interface CoreRevision {
  id: string;
  documentId: string;
  rev: number;
  slug: string;
  /** Hex-encoded compressed snapshot; empty when it spilled to the blob store. */
  snapshot: string;
  checksum: string;
  parentRev: number | null;
  message: string | null;
  createdAt: number;
  createdBy: string;
}

type CoreRevisionMetadata = Omit<CoreRevision, "snapshot">;

function toRevision(row: CoreRevision): Revision {
  return {
    ...row,
    snapshot: Buffer.from(row.snapshot, "hex"),
    createdAt: new Date(row.createdAt * 1000),
  };
}

function toRevisionMetadata(row: CoreRevisionMetadata): Omit<Revision, "snapshot"> {
  return { ...row, createdAt: new Date(row.createdAt * 1000) };
}

/** Remove the spilled snapshots of a document whose rows are gone. */
export async function deleteRevisionSnapshots(
  s: SpaceStore,
  documentId: string,
): Promise<void> {
  await invoke(s, "revisions.deleteSnapshots", { documentId });
}

/** Returns when the most recent revision was created without loading its snapshot. */
export async function getLatestRevisionCreatedAt(
  s: SpaceStore,
  documentId: string,
): Promise<Date | null> {
  const createdAt = await invoke<number | null>(s, "revisions.latestCreatedAt", {
    documentId,
  });
  return createdAt === null ? null : new Date(createdAt * 1000);
}

export async function createRevision(
  s: SpaceStore,
  documentId: string,
  documentContent: string,
  userId: string,
  options: CreateRevisionOptions = {},
): Promise<Revision> {
  const created = await invoke<CoreRevision>(
    s,
    "revisions.create",
    { documentId, content: documentContent, options },
    { userId },
  );
  return toRevision(created);
}

export async function getRevision(
  s: SpaceStore,
  documentId: string,
  rev: number,
): Promise<Revision | null> {
  const row = await invoke<CoreRevision | null>(s, "revisions.get", {
    documentId,
    rev,
  });
  return row === null ? null : toRevision(row);
}

export async function getRevisionContent(
  s: SpaceStore,
  documentId: string,
  rev: number,
): Promise<string | null> {
  return invoke<string | null>(s, "revisions.getContent", { documentId, rev });
}

export async function resolvePublishedDocumentContent<
  T extends {
    id: string;
    content?: string;
    publishedRev: number | null;
  },
>(s: SpaceStore, document: T): Promise<T> {
  if (document.publishedRev === null) return document;

  const content = await getRevisionContent(s, document.id, document.publishedRev);
  return content === null ? document : { ...document, content };
}

/** The base a canvas revision names, or null when `rev` is not one. */
export async function getCanvasRevisionBaseKey(
  s: SpaceStore,
  documentId: string,
  rev: number,
): Promise<string | null> {
  return invoke<string | null>(s, "revisions.canvasBaseKey", {
    documentId,
    rev,
  });
}

/**
 * Restores `rev`. A canvas is replaced by a copy of the revision's base and
 * its room reloads; anything else returns the content for the caller to write.
 */
export async function restoreRevision(
  s: SpaceStore,
  documentId: string,
  rev: number,
  userId: string,
  message?: string,
): Promise<{ revision: Revision; content: string } | null> {
  const restored = await invoke<{ revision: CoreRevision; content: string } | null>(
    s,
    "revisions.restore",
    { documentId, rev, message },
    { userId },
  );
  return restored === null
    ? null
    : { revision: toRevision(restored.revision), content: restored.content };
}

export async function getRevisionMetadata(
  s: SpaceStore,
  documentId: string,
  rev: number,
): Promise<Omit<Revision, "snapshot"> | null> {
  const row = await invoke<CoreRevisionMetadata | null>(s, "revisions.getMetadata", {
    documentId,
    rev,
  });
  return row === null ? null : toRevisionMetadata(row);
}

export async function listRevisionMetadata(
  s: SpaceStore,
  documentId: string,
): Promise<Omit<Revision, "snapshot">[]> {
  const rows = await invoke<CoreRevisionMetadata[]>(s, "revisions.list", {
    documentId,
  });
  return rows.map(toRevisionMetadata);
}
