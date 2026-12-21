import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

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
