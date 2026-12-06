import type { SpaceStore } from "#db/client/store.ts";
import { getDocumentBySlug } from "#db/space/documents.ts";
import { repositoryDocumentType } from "#documents/types.ts";
import { type BlobStore, deletePrefix } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { repoPrefix } from "./state.ts";

export interface RepositoryDocument {
  id: string;
  slug: string;
  writable: boolean;
  defaultBranch: string;
}

export async function resolveRepository(
  store: SpaceStore,
  slug: string,
): Promise<RepositoryDocument | null> {
  const doc = await getDocumentBySlug(store, slug);
  if (!doc || doc.type !== repositoryDocumentType) return null;

  return {
    id: doc.id,
    slug: doc.slug,
    writable: !doc.archived && !doc.readonly,
    defaultBranch: "main",
  };
}

export async function deleteRepositoryObjects(
  platform: Platform,
  storage: BlobStore,
  spaceId: string,
  documentId: string,
): Promise<number> {
  const removed = await deletePrefix(storage, spaceId, `${repoPrefix(documentId)}/`);

  await platform.git?.forget(spaceId, documentId);
  if (removed > 0) {
    appLogger.info("Deleted repository objects", { spaceId, documentId, removed });
  }
  return removed;
}
