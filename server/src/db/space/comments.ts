import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { comment } from "#db/schema/space.ts";

export type Comment = typeof comment.$inferSelect;

type CoreComment = Omit<Comment, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

function toComment(row: CoreComment): Comment {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

export async function createComment(
  s: SpaceStore,
  resourceType: string,
  resourceId: string,
  content: string,
  createdBy: string,
  parentId: string | null = null,
  type: string = "comment",
  reference?: string,
): Promise<Comment> {
  const created = await invoke<CoreComment>(
    s,
    "comments.create",
    { resourceType, resourceId, content, parentId, type, reference },
    { userId: createdBy },
  );
  return toComment(created);
}

export async function listComments(
  s: SpaceStore,
  resourceType: string,
  resourceId: string,
): Promise<Comment[]> {
  const rows = await invoke<CoreComment[]>(s, "comments.list", {
    resourceType,
    resourceId,
  });
  return rows.map(toComment);
}

/**
 * @param resource Confine the lookup to one resource. A comment id alone says
 *   nothing about which document the comment hangs off, so a caller that
 *   authorized against a document must scope the read to it — otherwise the
 *   authorized resource and the acted-on one are free to differ.
 */
export async function getComment(
  s: SpaceStore,
  commentId: string,
  resource?: { type: string; id: string },
): Promise<Comment | undefined> {
  const row = await invoke<CoreComment | null>(s, "comments.get", {
    id: commentId,
    resourceType: resource?.type,
    resourceId: resource?.id,
  });
  return row ? toComment(row) : undefined;
}

export async function updateCommentReferences(
  s: SpaceStore,
  commentIds: string[],
  reference: string,
): Promise<void> {
  if (commentIds.length === 0) return;
  await invoke(s, "comments.updateReferences", { ids: commentIds, reference });
}

export async function archiveComment(s: SpaceStore, commentId: string): Promise<void> {
  await invoke(s, "comments.archive", { id: commentId });
}

export async function archiveComments(
  s: SpaceStore,
  commentIds: string[],
): Promise<void> {
  if (commentIds.length === 0) return;
  await invoke(s, "comments.archiveMany", { ids: commentIds });
}

export async function listThreadParticipantIds(
  s: SpaceStore,
  documentId: string,
  reference: string | null,
  parentId: string | null,
): Promise<string[]> {
  return invoke<string[]>(s, "comments.threadParticipants", {
    documentId,
    reference,
    parentId,
  });
}
