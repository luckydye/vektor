import type { CanvasSnapshot } from "@vektorapp/canvas/server";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { canvasWorkingSet, canvasWorkingSetIsOpen } from "#realtime/canvasStore.ts";
import type { StoredDocumentContent } from "./documents.ts";

export type { CanvasSnapshot };

export async function readCanvasSnapshot(
  s: SpaceStore,
  documentId: string,
): Promise<CanvasSnapshot> {
  if (canvasWorkingSetIsOpen(s.spaceId, documentId)) {
    return (await canvasWorkingSet(s, documentId)).snapshot();
  }
  return invoke<CanvasSnapshot>(s, "canvas.readSnapshot", { documentId });
}

export function parseCanvasSnapshot(content: string): {
  shapes?: unknown;
  strokes?: unknown;
} {
  if (!content.trim()) return {};
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Canvas content must be an object with shapes and strokes");
  }
  return parsed as { shapes?: unknown; strokes?: unknown };
}

export async function storeCanvasContent(
  s: SpaceStore,
  documentId: string,
  content: string,
): Promise<StoredDocumentContent> {
  return invoke<StoredDocumentContent>(s, "canvas.storeContent", {
    documentId,
    content,
  });
}
