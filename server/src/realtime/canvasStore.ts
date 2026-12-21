import {
  type CanvasDocumentHandle,
  type CanvasStorage,
  type OpenCanvasOptions,
  openCanvas,
} from "@vektorapp/canvas/server";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";

export {
  CanvasCatchUpError,
  type CanvasDocumentHandle,
  type CanvasLoadQuery,
} from "@vektorapp/canvas/server";

const workingSets = new Map<string, Promise<CanvasDocumentHandle>>();
const flushListeners = new Map<
  string,
  Set<(payload: { seq: number; bounds: [number, number, number, number] }) => void>
>();

function workingSetKey(spaceId: string, documentId: string): string {
  return `${spaceId}:${documentId}`;
}

export function onCanvasFlushed(
  spaceId: string,
  documentId: string,
  listener: (payload: { seq: number; bounds: [number, number, number, number] }) => void,
): () => void {
  const key = workingSetKey(spaceId, documentId);
  let set = flushListeners.get(key);
  if (!set) {
    set = new Set();
    flushListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) flushListeners.delete(key);
  };
}

function spaceCanvasStorage(s: SpaceStore): CanvasStorage {
  return {
    stat: (key) => s.platform.blobStore.stat(s.spaceId, key),
    readStream: (key, range) => s.platform.blobStore.readStream(s.spaceId, key, range),
    put: (key, data) => s.platform.blobStore.put(s.spaceId, key, Buffer.from(data)),
    putStream: (key, stream) => s.platform.blobStore.putStream(s.spaceId, key, stream),
    list: (options) => s.platform.blobStore.list(s.spaceId, options),
    baseKey: (documentId) => canvasBaseKey(s, documentId),
    commitBaseKey: (documentId, from, to) =>
      invoke<boolean>(s, "canvas.commitBaseKey", { documentId, from, to }),
    warn: (message, details) =>
      appLogger.warn(message, { spaceId: s.spaceId, ...details }),
  };
}

export function canvasWorkingSet(
  s: SpaceStore,
  documentId: string,
  options?: OpenCanvasOptions,
): Promise<CanvasDocumentHandle> {
  const key = workingSetKey(s.spaceId, documentId);
  let opening = workingSets.get(key);
  if (!opening) {
    opening = openCanvas(spaceCanvasStorage(s), documentId, {
      onFlushed: (payload) => {
        options?.onFlushed?.(payload);
        for (const listener of flushListeners.get(key) ?? []) listener(payload);
      },
    });
    workingSets.set(key, opening);
    opening.catch(() => {
      if (workingSets.get(key) === opening) workingSets.delete(key);
    });
  }
  return opening;
}

export function dropCanvasWorkingSet(spaceId: string, documentId: string): void {
  const key = workingSetKey(spaceId, documentId);
  workingSets.delete(key);
  flushListeners.delete(key);
}

export function openCanvasWorkingSetKeys(): string[] {
  return [...workingSets.keys()];
}

/**
 * This process is the only writer of canvases. Without an open working set,
 * storage holds the whole canvas; with one, unflushed edits live only here.
 */
export function canvasWorkingSetIsOpen(spaceId: string, documentId: string): boolean {
  return workingSets.has(workingSetKey(spaceId, documentId));
}

export async function canvasBaseKey(s: SpaceStore, documentId: string): Promise<string> {
  return invoke<string>(s, "canvas.baseKey", { documentId });
}

export async function collectCanvasGarbage(
  s: SpaceStore,
  documentId: string,
): Promise<number> {
  return invoke<number>(s, "canvas.garbage", { documentId });
}
