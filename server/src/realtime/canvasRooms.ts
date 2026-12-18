import type { BBox } from "@vektorapp/canvas/document/format/records.ts";

import {
  appendCanvasRecords,
  type CanvasWorkingSet,
  canvasWorkingSet,
  collectCanvasGarbage,
  compactCanvas,
  dropCanvasWorkingSet,
  FLUSH_BYTES,
  FLUSH_DELAY_MS,
  flushCanvas,
  openCanvasWorkingSetKeys,
  pendingBytes,
  restoreCanvasBase,
  snapshotCanvasBase,
} from "#db/space/canvasStore.ts";
import {
  createRevision,
  getLatestRevisionCreatedAt,
  type Revision,
} from "#db/space/revisions.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { every } from "#utils/every.ts";
import {
  type CanvasFlushedPayload,
  type CanvasReloadPayload,
  encodeCanvasOps,
  type RealtimeSocket,
  WsMsgType,
  wsEncodeDocumentFrame,
} from "./protocol.ts";

interface CanvasRoom {
  spaceId: string;
  documentId: string;
  clients: Set<RealtimeSocket>;
  ordering: Promise<unknown>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  writeBlocked: boolean;
  idleSince: number | null;
  lastEditorId: string | null;
  checkpointCheckedAt: number;
}

const canvasRooms = new Map<string, CanvasRoom>();

function roomKey(spaceId: string, documentId: string): string {
  return `${spaceId}:${documentId}`;
}

export function canvasRoom(spaceId: string, documentId: string): CanvasRoom {
  const key = roomKey(spaceId, documentId);
  let room = canvasRooms.get(key);
  if (!room) {
    room = {
      spaceId,
      documentId,
      clients: new Set(),
      ordering: Promise.resolve(),
      flushTimer: null,
      writeBlocked: false,
      idleSince: null,
      lastEditorId: null,
      checkpointCheckedAt: 0,
    };
    canvasRooms.set(key, room);
  }
  return room;
}

export async function roomWorkingSet(
  platform: Platform,
  room: CanvasRoom,
): Promise<CanvasWorkingSet> {
  return canvasWorkingSet({ platform, spaceId: room.spaceId }, room.documentId);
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

export function canvasJoinedPayload(ws: CanvasWorkingSet) {
  return { epoch: ws.epoch, seq: ws.seq, bounds: ws.bounds };
}

export function setCanvasRoomWriteBlocked(
  spaceId: string,
  documentId: string,
  blocked: boolean,
): boolean {
  const room = canvasRooms.get(roomKey(spaceId, documentId));
  if (!room) return false;
  const previous = room.writeBlocked;
  room.writeBlocked = blocked;
  return previous;
}

export function submitCanvasOps(
  platform: Platform,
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
    const ws = await roomWorkingSet(platform, room);
    if (ops.epoch !== null && ops.epoch !== ws.epoch) return null;
    const accepted = await appendCanvasRecords(ws, ops.records);
    if (ops.editorId && accepted.length > 0) room.lastEditorId = ops.editorId;
    broadcast(
      room,
      frame(
        room,
        WsMsgType.CanvasOps,
        encodeCanvasOps({ opId: ops.opId, records: accepted, source: ops.source }),
      ),
    );
    scheduleFlush(platform, room, ws);
    return { seq: ws.seq, dropped: ops.records.length - accepted.length };
  });
  room.ordering = run.catch(() => undefined);
  return run;
}

function scheduleFlush(platform: Platform, room: CanvasRoom, ws: CanvasWorkingSet): void {
  if (pendingBytes(ws) >= FLUSH_BYTES) {
    void flushCanvasRoom(platform, room);
    return;
  }
  if (room.flushTimer || ws.pending.length === 0) return;
  room.flushTimer = setTimeout(() => {
    room.flushTimer = null;
    void flushCanvasRoom(platform, room);
  }, FLUSH_DELAY_MS);
  room.flushTimer.unref?.();
}

async function flushCanvasRoom(platform: Platform, room: CanvasRoom): Promise<number> {
  if (room.flushTimer) {
    clearTimeout(room.flushTimer);
    room.flushTimer = null;
  }
  const ws = await roomWorkingSet(platform, room);
  let flushed: { seq: number; bounds: BBox } | null;
  try {
    flushed = await flushCanvas(ws);
  } catch (error) {
    appLogger.warn("Failed to flush canvas records; retrying", {
      error,
      spaceId: room.spaceId,
      documentId: room.documentId,
    });
    room.flushTimer = setTimeout(() => {
      room.flushTimer = null;
      void flushCanvasRoom(platform, room);
    }, FLUSH_DELAY_MS);
    room.flushTimer.unref?.();
    throw error;
  }
  if (!flushed) return ws.pending.length > 0 ? ws.pending[0].seq - 1 : ws.seq;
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
  void compactCanvas(ws).catch((error) => {
    appLogger.warn("Failed to compact canvas", {
      error,
      spaceId: room.spaceId,
      documentId: room.documentId,
    });
  });
  void checkpointIfDue(platform, room).catch((error) => {
    appLogger.warn("Failed to create a canvas checkpoint", {
      error,
      spaceId: room.spaceId,
      documentId: room.documentId,
    });
  });
  return flushed.seq;
}

/**
 * Takes a revision of the canvas as it is right now. Saves and checkpoints
 * within three hours of an unpublished latest revision overwrite it (the core
 * compacts them); restores always add one.
 */
export function createCanvasRevision(
  platform: Platform,
  spaceId: string,
  documentId: string,
  userId: string,
  options: { kind: "save" | "checkpoint"; message?: string },
): Promise<Revision> {
  const room = canvasRoom(spaceId, documentId);
  const run = room.ordering.then(async () => {
    const ws = await roomWorkingSet(platform, room);
    await flushCanvasRoom(platform, room);
    const canvasBaseKey = await snapshotCanvasBase(ws);
    return createRevision({ platform, spaceId }, documentId, "", userId, {
      ...options,
      canvasBaseKey,
    });
  });
  room.ordering = run.catch(() => undefined);
  return run;
}

const CHECKPOINT_INTERVAL_MS = 3 * 60 * 60 * 1000;
const CHECKPOINT_CHECK_MS = 60 * 1000;

/** Like collaborative text documents: a checkpoint once the latest revision is 3h old. */
async function checkpointIfDue(platform: Platform, room: CanvasRoom): Promise<void> {
  const editorId = room.lastEditorId;
  const now = Date.now();
  if (!editorId || now - room.checkpointCheckedAt < CHECKPOINT_CHECK_MS) return;
  room.checkpointCheckedAt = now;
  const latest = await getLatestRevisionCreatedAt(
    { platform, spaceId: room.spaceId },
    room.documentId,
  );
  if (latest && now - latest.getTime() < CHECKPOINT_INTERVAL_MS) return;
  await createCanvasRevision(platform, room.spaceId, room.documentId, editorId, {
    kind: "checkpoint",
    message: "Collaboration checkpoint",
  });
}

export async function waitForCanvasFlush(
  platform: Platform,
  room: CanvasRoom,
  seq: number,
): Promise<void> {
  const flushed = await flushCanvasRoom(platform, room);
  if (flushed < seq) throw new Error(`Canvas flush stopped at ${flushed}, before ${seq}`);
}

export async function settleCanvasRoom(
  platform: Platform,
  spaceId: string,
  documentId: string,
): Promise<void> {
  if (!openCanvasWorkingSetKeys().includes(roomKey(spaceId, documentId))) return;
  const room = canvasRoom(spaceId, documentId);
  await room.ordering;
  await flushCanvasRoom(platform, room);
}

function broadcastCanvasReload(room: CanvasRoom, ws: CanvasWorkingSet): void {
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
  platform: Platform,
  spaceId: string,
  documentId: string,
  baseKey: string,
): Promise<void> {
  const room = canvasRoom(spaceId, documentId);
  const run = room.ordering.then(async () => {
    const ws = await roomWorkingSet(platform, room);
    await restoreCanvasBase(ws, baseKey);
    broadcastCanvasReload(room, ws);
  });
  room.ordering = run.catch(() => undefined);
  await run;
}

export function leaveCanvasRoom(
  platform: Platform,
  room: CanvasRoom,
  socket: RealtimeSocket,
): void {
  room.clients.delete(socket);
  if (room.clients.size > 0) return;
  room.idleSince = Date.now();
  void flushCanvasRoom(platform, room).catch(() => undefined);
}

const ROOM_GRACE_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

async function sweepCanvasRooms(platform: Platform, now = Date.now()): Promise<void> {
  for (const key of openCanvasWorkingSetKeys()) {
    const separator = key.indexOf(":");
    const spaceId = key.slice(0, separator);
    const documentId = key.slice(separator + 1);
    const room = canvasRoom(spaceId, documentId);
    if (room.clients.size > 0) {
      room.idleSince = null;
      continue;
    }
    room.idleSince ??= now;
    if (now - room.idleSince < ROOM_GRACE_MS) continue;
    try {
      const ws = await roomWorkingSet(platform, room);
      await flushCanvasRoom(platform, room);
      await ws.compacting;
      if (room.clients.size > 0 || ws.pending.length > 0) continue;
      dropCanvasWorkingSet(spaceId, documentId);
      canvasRooms.delete(key);
      try {
        await collectCanvasGarbage(ws.store, documentId);
      } finally {
      }
    } catch (error) {
      appLogger.warn("Failed to evict a canvas working set", {
        error,
        spaceId,
        documentId,
      });
    }
  }
}

export function startCanvasRoomSweep(platform: Platform): () => void {
  let sweeping = false;
  return every(SWEEP_INTERVAL_MS, () => {
    if (sweeping) return;
    sweeping = true;
    void sweepCanvasRooms(platform).finally(() => {
      sweeping = false;
    });
  });
}

export async function flushAllCanvasRooms(platform: Platform): Promise<void> {
  for (const key of openCanvasWorkingSetKeys()) {
    const separator = key.indexOf(":");
    const room = canvasRoom(key.slice(0, separator), key.slice(separator + 1));
    await flushCanvasRoom(platform, room).catch((error) => {
      appLogger.error("Failed to flush a canvas at shutdown", {
        error,
        spaceId: room.spaceId,
        documentId: room.documentId,
      });
    });
  }
}
