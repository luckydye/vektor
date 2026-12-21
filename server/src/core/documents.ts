import {
  type AclViewer,
  needsDocumentFilter,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { filterReadableResources, listAccessibleResources } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import type { CoreArgs } from "#core/methods.ts";
import type { DocumentListing, DocumentMeta } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";

async function readableDocumentIds(
  s: SpaceStore,
  viewer: AclViewer | null,
  minPermission: Permission = Permission.VIEWER,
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
    minPermission,
  );
  return [...readable];
}

type Options<
  M extends "documents.list" | "documents.listArchived" | "documents.children",
> = Omit<CoreArgs<M>, "readable" | "countTotal">;

export async function listDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
  options: Options<"documents.list">,
): Promise<DocumentListing> {
  return invoke(s, "documents.list", {
    ...options,
    readable: await readableDocumentIds(s, viewer),
    countTotal: viewer !== null,
  });
}

export async function listArchivedDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
  options: Options<"documents.listArchived">,
): Promise<{ documents: DocumentMeta[]; nextCursor: string | null }> {
  return invoke(s, "documents.listArchived", {
    ...options,
    readable: await readableDocumentIds(s, viewer, Permission.EDITOR),
  });
}

export async function listPinnedDocuments(
  s: SpaceStore,
  viewer: AclViewer | null,
): Promise<DocumentMeta[]> {
  return invoke(s, "documents.listPinned", {
    readable: await readableDocumentIds(s, viewer),
  });
}

export async function listDocumentsByCategories(
  s: SpaceStore,
  viewer: AclViewer | null,
  categorySlugs: string[],
  userEmail?: string,
): Promise<Array<[slug: string, documents: DocumentMeta[]]>> {
  return invoke(s, "documents.allByCategories", {
    categorySlugs,
    readable: await readableDocumentIds(s, viewer),
    userEmail,
  });
}

export async function listDocumentChildren(
  s: SpaceStore,
  viewer: AclViewer | null,
  options: Options<"documents.children">,
): Promise<DocumentListing> {
  return invoke(s, "documents.children", {
    ...options,
    readable: await readableDocumentIds(s, viewer),
  });
}

export async function resolvePublishedDocumentContent<
  T extends { id: string; content?: string; publishedRev: number | null },
>(s: SpaceStore, document: T): Promise<T> {
  if (document.publishedRev === null) return document;

  const content = await invoke(s, "revisions.getContent", {
    documentId: document.id,
    rev: document.publishedRev,
  });
  return content === null ? document : { ...document, content };
}
