/**
 * A canvas as snapshot JSON (`{ version, shapes, strokes }`), for consumers
 * that read or write the document whole: content reads, search, export, the
 * agent's canvas API.
 */

import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { StoredDocumentContent } from "./documentContent.ts";

export interface CanvasSnapshot {
  version: 1;
  shapes: Record<string, unknown>[];
  strokes: Record<string, unknown>[];
}

/** Every live object of the canvas, as merged now, pending records included. */
export async function readCanvasSnapshot(
  s: SpaceStore,
  documentId: string,
): Promise<CanvasSnapshot> {
  return invoke<CanvasSnapshot>(s, "canvas.snapshot", { documentId });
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

/** A new canvas's content: snapshot JSON written as its first base. */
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
