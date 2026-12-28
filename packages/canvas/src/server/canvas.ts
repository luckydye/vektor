import type { BBox } from "#canvas-lib/document/format/records.ts";
import {
  type CanvasSnapshot,
  diffCanvasSnapshot,
  readCanvasSnapshot,
} from "./snapshot.ts";
import {
  appendCanvasRecords,
  assertCanCatchUp,
  CanvasCatchUpError,
  type CanvasLoadQuery,
  type CanvasStorage,
  type CanvasWorkingSet,
  compactCanvas,
  FLUSH_BYTES,
  FLUSH_DELAY_MS,
  flushCanvas,
  loadCanvas,
  openCanvasWorkingSet,
  pendingBytes,
  restoreCanvasBase,
  snapshotCanvasBase,
} from "./store.ts";

export {
  CanvasCatchUpError,
  type CanvasLoadQuery,
  type CanvasSnapshot,
  type CanvasStorage,
};

export interface OpenCanvasOptions {
  /** Keeps this epoch if no edit was made or lost since. */
  resume?: { epoch: string; seq: number };
  /** Called when there is something to flush again. */
  onChanged?: () => void;
  onFlushed?: (payload: { seq: number; bounds: BBox }) => void;
}

export interface CanvasDocumentHandle {
  readonly documentId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly bounds: BBox;
  append(records: readonly Uint8Array[]): Promise<Uint8Array[]>;
  load(query: CanvasLoadQuery): AsyncGenerator<Uint8Array>;
  flush(): Promise<number>;
  settle(): Promise<boolean>;
  snapshot(): Promise<CanvasSnapshot>;
  diff(next: {
    shapes?: unknown;
    strokes?: unknown;
  }): Promise<{ ids: string[]; records: Uint8Array[] }>;
  createRevisionBase(): Promise<string>;
  restoreBase(revisionBaseKey: string): Promise<void>;
}

function wrapWorkingSet(
  ws: CanvasWorkingSet,
  options: OpenCanvasOptions = {},
): CanvasDocumentHandle {
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  };

  const armTimer = () => {
    if (flushTimer || ws.pending.length === 0) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush().catch(() => undefined);
    }, FLUSH_DELAY_MS);
    flushTimer.unref?.();
  };

  const scheduleFlush = () => {
    if (pendingBytes(ws) >= FLUSH_BYTES) {
      void flush().catch(() => undefined);
      return;
    }
    armTimer();
  };

  const flush = async (): Promise<number> => {
    clearTimer();
    let flushed: { seq: number; bounds: BBox } | null;
    try {
      flushed = await flushCanvas(ws);
    } catch (error) {
      ws.store.warn?.("Failed to flush canvas records; retrying", {
        error,
        documentId: ws.documentId,
      });
      armTimer();
      throw error;
    }
    if (!flushed) return ws.pending.length > 0 ? ws.pending[0].seq - 1 : ws.seq;
    options.onFlushed?.(flushed);
    void compactCanvas(ws).catch((error) => {
      ws.store.warn?.("Failed to compact canvas", {
        error,
        documentId: ws.documentId,
      });
    });
    return flushed.seq;
  };

  return {
    get documentId() {
      return ws.documentId;
    },
    get epoch() {
      return ws.epoch;
    },
    get seq() {
      return ws.seq;
    },
    get bounds() {
      return ws.bounds;
    },
    append: async (records) => {
      const accepted = await appendCanvasRecords(ws, records);
      if (accepted.length === 0) return accepted;
      if (ws.pending.length === accepted.length) options.onChanged?.();
      scheduleFlush();
      return accepted;
    },
    load: (query) => {
      assertCanCatchUp(ws, query);
      return loadCanvas(ws, query);
    },
    flush,
    settle: async () => {
      await flush();
      await ws.compacting;
      return ws.pending.length === 0;
    },
    snapshot: () => readCanvasSnapshot(ws),
    diff: (next) => diffCanvasSnapshot(ws, next),
    createRevisionBase: async () => {
      await flush();
      return snapshotCanvasBase(ws);
    },
    restoreBase: async (revisionBaseKey) => {
      // Clients resend edits they were not told are persisted, which would undo the restore.
      await flush();
      await restoreCanvasBase(ws, revisionBaseKey);
    },
  };
}

export async function openCanvas(
  storage: CanvasStorage,
  documentId: string,
  options?: OpenCanvasOptions,
): Promise<CanvasDocumentHandle> {
  const ws = await openCanvasWorkingSet(storage, documentId);
  if (options?.resume?.seq === ws.seq) ws.epoch = options.resume.epoch;
  return wrapWorkingSet(ws, options);
}
