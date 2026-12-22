import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";

export async function resolvePublishedDocumentContent<
  T extends { id: string; content?: string; publishedRev: number | null },
>(platform: Platform, spaceId: string, document: T): Promise<T> {
  if (document.publishedRev === null) return document;

  const content = await invoke(spaceId, "revisions.getContent", {
    documentId: document.id,
    rev: document.publishedRev,
  });
  return content === null ? document : { ...document, content };
}
