import { invoke } from "#core/client.ts";

export async function resolvePublishedDocumentContent<
  T extends { id: string; content?: string; publishedRev: number | null },
>(spaceId: string, document: T): Promise<T> {
  if (document.publishedRev === null) return document;

  const content = await invoke(spaceId, "revisions.getContent", {
    documentId: document.id,
    rev: document.publishedRev,
  });
  return content === null ? document : { ...document, content };
}
