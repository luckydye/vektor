import { invoke } from "#core/client.ts";
import type { Revision } from "#core/types.ts";
import { appLogger } from "#observability/logger.ts";
import {
  type CanvasDocumentHandle,
  canvasWorkingSet,
  dropCanvasWorkingSet,
  keepCanvas,
  onCanvasFlushed,
  openCanvasWorkingSetKeys,
} from "#realtime/canvasStore.ts";
import {
  type CanvasFlushedPayload,
  type CanvasReloadPayload,
  encodeCanvasOps,
  type RealtimeSocket,
  WsMsgType,
  wsEncodeDocumentFrame,
} from "./protocol.ts";
import { findSpaceSync, spaceSync } from "./spaceSync.ts";

interface CanvasRoom {
  spaceId: string;
  documentId: string;
  clients: Set<RealtimeSocket>;
  /** The epoch of the canvas its clients know. */
  epoch: string | null;
  ordering: Promise<unknown>;
  writeBlocked: boolean;
  idleSince: number | null;
  lastEditorId: string | null;
  checkpointCheckedAt: number;
  unsubscribeFlush: (() => void) | null;
}

export function canvasRoom(spaceId: string, documentId: string): CanvasRoom {
  const rooms = spaceSync(spaceId).canvasRooms as Map<string, CanvasRoom>;
  let room = rooms.get(documentId);
  if (!room) {
    room = {
      spaceId,
      documentId,
      clients: new Set(),
      epoch: null,
      ordering: Promise.resolve(),
      writeBlocked: false,
      idleSince: null,
      lastEditorId: null,
      checkpointCheckedAt: 0,
      unsubscribeFlush: null,
    };
    rooms.set(documentId, room);
  }
  return room;
}

function attachFlushListener(room: CanvasRoom): void {
  if (room.unsubscribeFlush) return;
  room.unsubscribeFlush = onCanvasFlushed(room.spaceId, room.documentId, (flushed) => {
    broadcast(
      room,
      frame(
        room,
        WsMsgType.CanvasFlushed,
        jsonPayload({
          seq: flushed.seq,
          bounds: flushed.bounds,
        } satisfies CanvasFlushedPayload),
      ),
    );
    void checkpointIfDue(room).catch((error) => {
      appLogger.warn("Failed to create a canvas checkpoint", {
        error,
        spaceId: room.spaceId,
        documentId: room.documentId,
      });
    });
  });
}

export async function roomWorkingSet(room: CanvasRoom): Promise<CanvasDocumentHandle> {
  attachFlushListener(room);
  const ws = await canvasWorkingSet(room.spaceId, room.documentId);
  if (room.epoch !== null && room.epoch !== ws.epoch) broadcastCanvasReload(room, ws);
  room.epoch = ws.epoch;
  return ws;
}

function frame(room: CanvasRoom, type: WsMsgType, payload: Uint8Array): Uint8Array {
  return wsEncodeDocumentFrame(type, room.documentId, payload);
}

function jsonPayload(value: object): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function broadcast(room: CanvasRoom, data: Uint8Array): void {
  for (const client of room.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

export function canvasJoinedPayload(ws: CanvasDocumentHandle) {
  return { epoch: ws.epoch, seq: ws.seq, bounds: ws.bounds };
}

export function setCanvasRoomWriteBlocked(
  spaceId: string,
  documentId: string,
  blocked: boolean,
): boolean {
  const room = findSpaceSync(spaceId)?.canvasRooms.get(documentId) as
    | CanvasRoom
    | undefined;
  if (!room) return false;
  const previous = room.writeBlocked;
  room.writeBlocked = blocked;
  return previous;
}

export function submitCanvasOps(
  room: CanvasRoom,
  ops: {
    epoch: string | null;
    opId: string;
    records: Uint8Array[];
    source?: "user" | "ai";
    editorId?: string;
  },
): Promise<{ seq: number; dropped: number } | null> {
  const run = room.ordering.then(async () => {
    if (room.writeBlocked) throw new Error("Cannot edit readonly document");
    const ws = await roomWorkingSet(room);
    if (ops.epoch !== null && ops.epoch !== ws.epoch) return null;
    const accepted = await ws.append(ops.records);
    if (ops.editorId && accepted.length > 0) room.lastEditorId = ops.editorId;
    broadcast(
      room,
      frame(
        room,
        WsMsgType.CanvasOps,
        encodeCanvasOps({ opId: ops.opId, records: accepted, source: ops.source }),
      ),
    );
    return { seq: ws.seq, dropped: ops.records.length - accepted.length };
  });
  room.ordering = run.catch(() => undefined);
  return run;
}

async function flushCanvasRoom(room: CanvasRoom): Promise<number> {
  const ws = await roomWorkingSet(room);
  return ws.flush();
}

/**
 * Takes a revision of the canvas as it is right now. Saves and checkpoints
 * within three hours of an unpublished latest revision overwrite it (the core
 * compacts them); restores always add one.
 */
export function createCanvasRevision(
  spaceId: string,
  documentId: string,
  userId: string,
  options: { kind: "save" | "checkpoint"; message?: string },
): Promise<Revision> {
  const room = canvasRoom(spaceId, documentId);
  const run = room.ordering.then(async () => {
    const ws = await roomWorkingSet(room);
    const canvasBaseKey = await ws.createRevisionBase();
    return invoke(
      spaceId,
      "revisions.create",
      {
        documentId,
        content: "",
        options: {
          ...options,
          canvasBaseKey,
        },
      },
      { userId },
    );
  });
  room.ordering = run.catch(() => undefined);
  return run;
}

const CHECKPOINT_INTERVAL_MS = 3 * 60 * 60 * 1000;
const CHECKPOINT_CHECK_MS = 60 * 1000;

/** Like collaborative text documents: a checkpoint once the latest revision is 3h old. */
async function checkpointIfDue(room: CanvasRoom): Promise<void> {
  const editorId = room.lastEditorId;
  const now = Date.now();
  if (!editorId || now - room.checkpointCheckedAt < CHECKPOINT_CHECK_MS) return;
  room.checkpointCheckedAt = now;
  const latest = await invoke(room.spaceId, "revisions.latestCreatedAt", {
    documentId: room.documentId,
  });
  if (latest && now - latest.getTime() < CHECKPOINT_INTERVAL_MS) return;
  await createCanvasRevision(room.spaceId, room.documentId, editorId, {
    kind: "checkpoint",
    message: "Collaboration checkpoint",
  });
}

export async function waitForCanvasFlush(room: CanvasRoom, seq: number): Promise<void> {
  const flushed = await flushCanvasRoom(room);
  if (flushed < seq) throw new Error(`Canvas flush stopped at ${flushed}, before ${seq}`);
}

export async function settleCanvasRoom(
  spaceId: string,
  documentId: string,
): Promise<void> {
  if (!openCanvasWorkingSetKeys().includes(`${spaceId}:${documentId}`)) return;
  const room = canvasRoom(spaceId, documentId);
  await room.ordering;
  await flushCanvasRoom(room);
}

function broadcastCanvasReload(room: CanvasRoom, ws: CanvasDocumentHandle): void {
  broadcast(
    room,
    frame(
      room,
      WsMsgType.CanvasReload,
      jsonPayload({ epoch: ws.epoch, seq: ws.seq } satisfies CanvasReloadPayload),
    ),
  );
}

export async function restoreCanvasRevision(
  spaceId: string,
  documentId: string,
  baseKey: string,
): Promise<void> {
  const room = canvasRoom(spaceId, documentId);
  const run = room.ordering.then(async () => {
    const ws = await roomWorkingSet(room);
    await ws.restoreBase(baseKey);
    keepCanvas(spaceId, ws);
    await roomWorkingSet(room);
  });
  room.ordering = run.catch(() => undefined);
  await run;
}

export function leaveCanvasRoom(room: CanvasRoom, socket: RealtimeSocket): void {
  room.clients.delete(socket);
  if (room.clients.size > 0) return;
  room.idleSince = Date.now();
  void flushCanvasRoom(room).catch(() => undefined);
}

const ROOM_GRACE_MS = 10 * 60 * 1000;
export const CANVAS_SWEEP_INTERVAL_MS = 60 * 1000;

async function sweepCanvasRooms(
  onlySpace: string | undefined,
  graceMs: number,
): Promise<void> {
  const now = Date.now();
  for (const key of openCanvasWorkingSetKeys()) {
    const separator = key.indexOf(":");
    const spaceId = key.slice(0, separator);
    if (onlySpace && spaceId !== onlySpace) continue;
    const documentId = key.slice(separator + 1);
    const room = canvasRoom(spaceId, documentId);
    if (room.clients.size > 0) {
      room.idleSince = null;
      continue;
    }
    room.idleSince ??= now;
    if (now - room.idleSince < graceMs) continue;
    try {
      const ws = await roomWorkingSet(room);
      const clean = await ws.settle();
      if (room.clients.size > 0 || !clean) continue;
      room.unsubscribeFlush?.();
      room.unsubscribeFlush = null;
      dropCanvasWorkingSet(spaceId, documentId);
      findSpaceSync(spaceId)?.canvasRooms.delete(documentId);
      await invoke(spaceId, "canvas.garbage", { documentId });
    } catch (error) {
      appLogger.warn("Failed to evict a canvas working set", {
        error,
        spaceId,
        documentId,
      });
    }
  }
}

/**
 * Closes canvases nobody has open, in every space or only one. Passes run one
 * after another, since two at once could drop a canvas that was just reopened.
 */
export function canvasRoomSweep(onlySpace?: string): (graceMs?: number) => void {
  let sweeping = Promise.resolve();
  return (graceMs = ROOM_GRACE_MS) => {
    sweeping = sweeping.then(() => sweepCanvasRooms(onlySpace, graceMs));
  };
}

export async function flushAllCanvasRooms(): Promise<void> {
  for (const key of openCanvasWorkingSetKeys()) {
    const separator = key.indexOf(":");
    const room = canvasRoom(key.slice(0, separator), key.slice(separator + 1));
    await flushCanvasRoom(room).catch((error) => {
      appLogger.error("Failed to flush a canvas at shutdown", {
        error,
        spaceId: room.spaceId,
        documentId: room.documentId,
      });
    });
  }
}
