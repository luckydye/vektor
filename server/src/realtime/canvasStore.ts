import { AsyncLocalStorage } from "node:async_hooks";
import {
  type CanvasDocumentHandle,
  type CanvasSnapshot,
  type CanvasStorage,
  type OpenCanvasOptions,
  openCanvas,
} from "@vektorapp/canvas/server";
import { invoke } from "#core/client.ts";
import { blobs } from "#files/blobs.ts";
import { appLogger } from "#observability/logger.ts";
import {
  allSpaceSyncs,
  type CanvasFlushListener,
  findSpaceSync,
  spaceSync,
} from "./spaceSync.ts";

export {
  CanvasCatchUpError,
  type CanvasDocumentHandle,
  type CanvasLoadQuery,
} from "@vektorapp/canvas/server";

export function onCanvasFlushed(
  spaceId: string,
  documentId: string,
  listener: CanvasFlushListener,
): () => void {
  const listeners = spaceSync(spaceId).canvasFlushListeners;
  let set = listeners.get(documentId);
  if (!set) {
    set = new Set();
    listeners.set(documentId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) listeners.delete(documentId);
  };
}

/** Streams and timers call this after their request, so it keeps the context it was opened in. */
function spaceCanvasStorage(spaceId: string): CanvasStorage {
  const inContext = AsyncLocalStorage.snapshot();
  return {
    stat: (key) => inContext(blobs.stat, spaceId, key),
    readStream: (key, range) => inContext(blobs.readStream, spaceId, key, range),
    put: (key, data) => inContext(blobs.put, spaceId, key, Buffer.from(data)),
    putStream: (key, stream) => inContext(blobs.putStream, spaceId, key, stream),
    list: (options) => inContext(blobs.list, spaceId, options),
    baseKey: (documentId) =>
      inContext(() => invoke(spaceId, "canvas.baseKey", { documentId })),
    commitBaseKey: (documentId, from, to) =>
      inContext(() => invoke(spaceId, "canvas.commitBaseKey", { documentId, from, to })),
    warn: (message, details) => appLogger.warn(message, { spaceId, ...details }),
  };
}

/** Lets a canvas without unsaved edits keep its epoch when it is opened again. */
export function keepCanvas(spaceId: string, canvas: CanvasDocumentHandle): void {
  spaceSync(spaceId).roomStore?.write(canvas.documentId, {
    generation: canvas.epoch,
    marker: String(canvas.seq),
    state: new Uint8Array(),
  });
}

export function canvasWorkingSet(
  spaceId: string,
  documentId: string,
  options?: OpenCanvasOptions,
): Promise<CanvasDocumentHandle> {
  const state = spaceSync(spaceId);
  let opening = state.canvasWorkingSets.get(documentId);
  if (!opening) {
    const kept = state.roomStore?.read(documentId);
    opening = openCanvas(spaceCanvasStorage(spaceId), documentId, {
      resume: kept ? { epoch: kept.generation, seq: Number(kept.marker) } : undefined,
      onChanged: () => state.roomStore?.forget(documentId),
      onFlushed: (payload) => {
        void opening?.then((canvas) => {
          if (canvas.seq === payload.seq) keepCanvas(spaceId, canvas);
        });
        options?.onFlushed?.(payload);
        for (const listener of state.canvasFlushListeners.get(documentId) ?? []) {
          listener(payload);
        }
      },
    });
    state.canvasWorkingSets.set(documentId, opening);
    opening.then(
      (canvas) => {
        if (canvas.epoch !== kept?.generation) keepCanvas(spaceId, canvas);
      },
      () => {
        if (state.canvasWorkingSets.get(documentId) === opening) {
          state.canvasWorkingSets.delete(documentId);
        }
      },
    );
  }
  return opening;
}

export function dropCanvasWorkingSet(spaceId: string, documentId: string): void {
  const state = findSpaceSync(spaceId);
  if (!state) return;
  state.canvasWorkingSets.delete(documentId);
  state.canvasFlushListeners.delete(documentId);
}

export function openCanvasWorkingSetKeys(): string[] {
  const keys: string[] = [];
  for (const state of allSpaceSyncs()) {
    for (const documentId of state.canvasWorkingSets.keys()) {
      keys.push(`${state.spaceId}:${documentId}`);
    }
  }
  return keys;
}

/**
 * This process is the only writer of canvases. Without an open working set,
 * storage holds the whole canvas; with one, unflushed edits live only here.
 */
export function canvasWorkingSetIsOpen(spaceId: string, documentId: string): boolean {
  return findSpaceSync(spaceId)?.canvasWorkingSets.has(documentId) ?? false;
}

/** Parses canvas JSON as written by an editor or API caller, whose shapes are still unchecked. */
export function parseCanvasSnapshot(content: string): {
  shapes?: unknown;
  strokes?: unknown;
} {
  if (!content.trim()) return {};
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Canvas content must be an object with shapes and strokes");
  }
  return parsed;
}

/**
 * Reads the live canvas snapshot if a working set is open, otherwise reads the
 * committed snapshot from durable storage.
 */
export async function readLiveCanvasSnapshot(
  spaceId: string,
  documentId: string,
): Promise<CanvasSnapshot> {
  if (canvasWorkingSetIsOpen(spaceId, documentId)) {
    return (await canvasWorkingSet(spaceId, documentId)).snapshot();
  }
  return invoke(spaceId, "canvas.readSnapshot", { documentId });
}
