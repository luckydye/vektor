import type { CanvasSnapshot } from "@vektorapp/canvas/server";
import { parseCanvasSnapshot, readCanvasSnapshot } from "#core/canvasSnapshot.ts";
import { invoke } from "#core/client.ts";
import {
  type DocumentMeta,
  type DocumentWithProperties,
  documentIsReadonlyById,
  getDocument,
  getDocumentContent,
  updateDocument,
} from "#core/documents.ts";
import { getExtension } from "#core/extensions.ts";
import {
  createRevision,
  getLatestRevisionCreatedAt,
  type Revision,
} from "#core/revisions.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { getSeries, type SeriesRow } from "#series/catalog.ts";

export type { CanvasSnapshot, DocumentMeta, DocumentWithProperties, Revision, SeriesRow };

/**
 * Narrow persistence contract between the sync engine (`server/src/realtime/`)
 * and durable storage (`core/`). Realtime rooms and connections depend only on
 * this boundary rather than importing `#core/*` or `#series/*` internals.
 */
export interface SyncStorage {
  getDocument(store: SpaceStore, id: string): Promise<DocumentMeta | null>;
  getDocumentContent(store: SpaceStore, id: string): Promise<string | null>;
  updateDocument: typeof updateDocument;
  documentIsReadonly(store: SpaceStore, id: string): Promise<boolean>;
  createRevision: typeof createRevision;
  getLatestRevisionCreatedAt(store: SpaceStore, documentId: string): Promise<Date | null>;
  readCanvasSnapshot(store: SpaceStore, documentId: string): Promise<CanvasSnapshot>;
  parseCanvasSnapshot: typeof parseCanvasSnapshot;
  canvasBaseKey(store: SpaceStore, documentId: string): Promise<string>;
  commitCanvasBaseKey(
    store: SpaceStore,
    documentId: string,
    from: string,
    to: string,
  ): Promise<boolean>;
  collectCanvasGarbage(store: SpaceStore, documentId: string): Promise<number>;
  getExtension: typeof getExtension;
  getSeries(store: SpaceStore, name: string): Promise<SeriesRow | undefined>;
}

export const syncStorage: SyncStorage = {
  getDocument,
  getDocumentContent,
  updateDocument,
  documentIsReadonly: documentIsReadonlyById,
  createRevision,
  getLatestRevisionCreatedAt,
  readCanvasSnapshot,
  parseCanvasSnapshot,
  canvasBaseKey: (store, documentId) =>
    invoke<string>(store, "canvas.baseKey", { documentId }),
  commitCanvasBaseKey: (store, documentId, from, to) =>
    invoke<boolean>(store, "canvas.commitBaseKey", { documentId, from, to }),
  collectCanvasGarbage: (store, documentId) =>
    invoke<number>(store, "canvas.garbage", { documentId }),
  getExtension,
  getSeries,
};
