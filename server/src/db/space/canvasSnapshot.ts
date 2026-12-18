import { bodyMarkdown } from "@vektorapp/canvas/document/bodyText.ts";
import {
  EXTENSION_STATE_TYPE,
  objectToItem,
  objectType,
} from "@vektorapp/canvas/document/format/object.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { canvasWorkingSet, readAllCanvasObjects } from "#db/space/canvasStore.ts";
import type { StoredDocumentContent } from "./documents.ts";

export interface CanvasSnapshot {
  version: 1;
  shapes: Record<string, unknown>[];
  strokes: Record<string, unknown>[];
}

export async function readCanvasSnapshot(
  s: SpaceStore,
  documentId: string,
): Promise<CanvasSnapshot> {
  const ws = await canvasWorkingSet(s, documentId);
  const objects = await readAllCanvasObjects(ws);
  const shapes: Record<string, unknown>[] = [];
  const strokes: Record<string, unknown>[] = [];
  for (const object of objects) {
    if (objectType(object) === EXTENSION_STATE_TYPE) continue;
    const { kind, item } = objectToItem(object, bodyMarkdown(object.body));
    if (kind === "shape") shapes.push(item);
    else strokes.push(item);
  }
  return { version: 1, shapes, strokes };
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
