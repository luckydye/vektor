import { createHash, randomUUID } from "node:crypto";
import * as Y from "yjs";
import { invoke } from "#core/client.ts";
import type { EditOperation } from "#documents/edit.ts";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { docToHtml, nodeToHtml } from "#documents/schema/render.ts";
import type { DocNode } from "#documents/schema/specs.ts";
import { fragmentToNodes } from "#documents/schema/yDecode.ts";
import { applyDocToFragment, docNodesToY } from "#documents/schema/yEncode.ts";
import {
  type CollaborationContentFormat,
  contentFromDoc,
  docNodeFromContent,
  toCleanHtml,
} from "#documents/serialization.ts";
import { documentIsReadonly } from "#documents/types.ts";
import { appLogger } from "#observability/logger.ts";
import { traced } from "#observability/trace.ts";
import type { DocSerializer } from "#services/services.ts";
import { every } from "#utils/every.ts";
import { sanitizeDocumentHtml } from "#utils/html.ts";
import { writeCanvasSnapshot } from "./canvasEdits.ts";
import {
  parseCanvasSnapshot,
  readLiveCanvasSnapshot as readCanvasSnapshot,
} from "./canvasStore.ts";
import {
  encodeBase64,
  type PresenceEnvelope,
  type PresenceUser,
  type RealtimeSocket,
  WsMsgType,
  wsEncode,
  wsEncodeYjsUpdate,
  type YjsPersistedPayload,
} from "./protocol.ts";
import { allSpaceSyncs, findSpaceSync, spaceSync } from "./spaceSync.ts";

export interface YRoom {
  generation: string;
  doc?: Y.Doc;
  /** State vector of the doc as it was last loaded from or written to storage. */
  persisted?: Uint8Array;
  loading?: Promise<Y.Doc>;
  clients: Set<RealtimeSocket>;
  presences: Map<string, PresenceEnvelope>;
  writeBlocked?: boolean;
  lastPersistAt?: number;
  lastEditorId?: string;
  idleSince?: number;
}

function parseRoomKey(key: string): { spaceId: string; documentId: string } {
  const separator = key.indexOf(":");
  if (separator < 0) return { spaceId: "", documentId: key };
  return {
    spaceId: key.slice(0, separator),
    documentId: key.slice(separator + 1),
  };
}

/**
 * Compatibility view over per-space `SpaceSync.yRooms` maps keyed by
 * `"${spaceId}:${documentId}"`.
 */
export const yRooms = {
  get(key: string): YRoom | undefined {
    const { spaceId, documentId } = parseRoomKey(key);
    return findSpaceSync(spaceId)?.yRooms.get(documentId) as YRoom | undefined;
  },
  set(key: string, room: YRoom): void {
    const { spaceId, documentId } = parseRoomKey(key);
    spaceSync(spaceId).yRooms.set(documentId, room);
  },
  has(key: string): boolean {
    const { spaceId, documentId } = parseRoomKey(key);
    return findSpaceSync(spaceId)?.yRooms.has(documentId) ?? false;
  },
  delete(key: string): boolean {
    const { spaceId, documentId } = parseRoomKey(key);
    return findSpaceSync(spaceId)?.yRooms.delete(documentId) ?? false;
  },
  *keys(): IterableIterator<string> {
    for (const state of allSpaceSyncs()) {
      for (const documentId of state.yRooms.keys()) {
        yield `${state.spaceId}:${documentId}`;
      }
    }
  },
  *[Symbol.iterator](): IterableIterator<[string, YRoom]> {
    for (const state of allSpaceSyncs()) {
      for (const [documentId, room] of state.yRooms) {
        yield [`${state.spaceId}:${documentId}`, room as YRoom];
      }
    }
  },
};

const knownCollaborationContentFormats: Readonly<
  Record<string, CollaborationContentFormat>
> = {
  app: "source-code",
  workflow: "source-code",
};

function collaborationContentFormat(
  type: string | null | undefined,
): CollaborationContentFormat {
  return knownCollaborationContentFormats[type ?? ""] ?? "html";
}

export function roomKey(spaceId: string, documentId: string): string {
  return `${spaceId}:${documentId}`;
}

function splitRoomKey(key: string): { spaceId: string; documentId: string } | null {
  const separator = key.indexOf(":");
  if (separator < 0) return null;
  return {
    spaceId: key.slice(0, separator),
    documentId: key.slice(separator + 1),
  };
}

function contentMarker(content: string): string {
  return createHash("sha256").update(content).digest("base64");
}

/** Remembers the room as the one of this stored content. */
function keepRoom(
  spaceId: string,
  documentId: string,
  content: string,
  state: Uint8Array,
): void {
  spaceSync(spaceId).roomStore?.write(documentId, {
    generation: getRoom(spaceId, documentId).generation,
    marker: contentMarker(content),
    state,
  });
}

async function loadRoomDoc(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
): Promise<Y.Doc> {
  const meta = await invoke(spaceId, "documents.get", { id: documentId });
  if (!meta) return new Y.Doc();
  if (meta.type === "canvas") throw new Error("A canvas has no Yjs room");
  const content = (await invoke(spaceId, "documents.content", { id: documentId })) ?? "";

  const kept = spaceSync(spaceId).roomStore?.read(documentId);
  if (kept?.marker === contentMarker(content)) {
    getRoom(spaceId, documentId).generation = kept.generation;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, kept.state);
    return doc;
  }

  const doc = content
    ? await traced("loadYDoc", () =>
        docSerializer.deserialize(collaborationContentFormat(meta.type), content),
      )
    : new Y.Doc();
  keepRoom(spaceId, documentId, content, Y.encodeStateAsUpdate(doc));
  return doc;
}

export async function ensureRoomDoc(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
): Promise<Y.Doc> {
  const room = getRoom(spaceId, documentId);
  if (room.doc) return room.doc;

  room.loading ??= loadRoomDoc(docSerializer, spaceId, documentId).finally(() => {
    room.loading = undefined;
  });
  const doc = await room.loading;
  const current = getRoom(spaceId, documentId);
  if (!current.doc) {
    current.doc = doc;
    current.persisted = Y.encodeStateVector(doc);
  }
  return current.doc;
}

export function getRoom(spaceId: string, documentId: string): YRoom {
  const key = roomKey(spaceId, documentId);
  let room = yRooms.get(key);
  if (!room) {
    room = {
      generation: randomUUID(),
      clients: new Set(),
      presences: new Map(),
    };
    yRooms.set(key, room);
  }
  return room;
}

export function setYRoomWriteBlocked(
  spaceId: string,
  documentId: string,
  blocked: boolean,
): boolean {
  const room = yRooms.get(roomKey(spaceId, documentId));
  if (!room) return false;
  const previous = room.writeBlocked ?? false;
  room.writeBlocked = blocked;
  return previous;
}

function isJsonContent(content: string): boolean {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
}

function normalizeHtmlContent(content: string): string {
  if (!content.trim()) return content;
  try {
    return docToHtml(htmlToDoc(content));
  } catch {
    return content;
  }
}

export function getLiveDocumentContent(
  spaceId: string,
  documentId: string,
  type: string | null | undefined,
  persisted: string,
): string {
  const format = collaborationContentFormat(type);
  if (type === "canvas") return persisted;
  const room = yRooms.get(roomKey(spaceId, documentId));
  if (room?.doc) {
    if (format === "source-code") return contentFromDoc(format, room.doc);
    return toCleanHtml(room.doc);
  }
  if (format !== "html" || isJsonContent(persisted)) return persisted;
  return normalizeHtmlContent(persisted);
}

export function replaceLiveDocumentContent(
  spaceId: string,
  documentId: string,
  type: string | null | undefined,
  content: string,
): boolean {
  const room = yRooms.get(roomKey(spaceId, documentId));
  if (!room?.doc || type === "canvas") return false;

  const doc = room.doc;
  const format = collaborationContentFormat(type);
  const updates: Uint8Array[] = [];
  const captureUpdate = (update: Uint8Array) => updates.push(update);

  doc.on("update", captureUpdate);
  try {
    doc.transact(() => {
      applyDocToFragment(
        doc.getXmlFragment("default"),
        docNodeFromContent(format, content),
      );
    }, "server-edit");
  } finally {
    doc.off("update", captureUpdate);
  }

  for (const update of updates) {
    broadcastToRoom(room, wsEncodeYjsUpdate(documentId, update));
  }
  keepRoom(spaceId, documentId, content, Y.encodeStateAsUpdate(doc));
  return true;
}

function broadcastToRoom(room: YRoom, frame: Uint8Array): void {
  for (const client of room.clients) {
    if (client.readyState === 1) {
      client.send(frame);
    }
  }
}

const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const PERSIST_DEBOUNCE_MS = 1000;
const COLLABORATION_REVISION_INTERVAL_MS = 3 * 60 * 60 * 1000;
const MIN_PERSIST_INTERVAL_MS = 5000;

export async function persistYRoomDraft(
  docSerializer: DocSerializer,
  key: string,
): Promise<void> {
  const timer = persistTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(key);
  }

  const ids = splitRoomKey(key);
  if (!ids) return;

  const room = yRooms.get(key);
  if (!room?.doc) return;

  room.lastPersistAt = Date.now();

  const meta = await invoke(ids.spaceId, "documents.get", {
    id: ids.documentId,
  });
  if (!meta) return;

  if (documentIsReadonly(meta)) {
    appLogger.info("Skipped persisting a readonly document from its live room", {
      spaceId: ids.spaceId,
      documentId: ids.documentId,
    });
    return;
  }

  const doc = room.doc;
  const format = collaborationContentFormat(meta.type);
  const vector = Y.encodeStateVector(doc);
  const state = Y.encodeStateAsUpdate(doc);
  const content = await traced("persist.serialize", () =>
    docSerializer.serialize(format, doc, { sanitize: format === "html" }),
  );

  await traced("persist.write", () =>
    invoke(ids.spaceId, "documents.update", {
      id: ids.documentId,
      content,
      documentType: meta.type,
    }),
  );
  if (yRooms.get(key) === room && room.doc === doc) {
    room.persisted = vector;
    keepRoom(ids.spaceId, ids.documentId, content, state);
    broadcastToRoom(
      room,
      wsEncode(WsMsgType.YjsPersisted, {
        documentId: ids.documentId,
        generation: room.generation,
        persisted: encodeBase64(vector),
      } satisfies YjsPersistedPayload),
    );
  }

  if (format !== "html" || !room.lastEditorId) return;

  const latestRevisionCreatedAt = await invoke(ids.spaceId, "revisions.latestCreatedAt", {
    documentId: ids.documentId,
  });
  const revisionIsDue =
    !latestRevisionCreatedAt ||
    Date.now() - latestRevisionCreatedAt.getTime() >= COLLABORATION_REVISION_INTERVAL_MS;
  if (!revisionIsDue) return;

  await invoke(
    ids.spaceId,
    "revisions.create",
    {
      documentId: ids.documentId,
      content,
      options: {
        message: "Collaboration checkpoint",
        kind: "checkpoint",
      },
    },
    { userId: room.lastEditorId },
  );
}

export function persistYRoomDraftBestEffort(
  docSerializer: DocSerializer,
  key: string,
): void {
  void settledPersist(docSerializer, key);
}

function settledPersist(docSerializer: DocSerializer, key: string): Promise<void> {
  return persistYRoomDraft(docSerializer, key).catch((error) => {
    appLogger.warn("Failed to persist realtime room draft", { error, roomKey: key });
  });
}

function positiveDurationFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const ROOM_GRACE_MS = positiveDurationFromEnv("VEKTOR_YJS_ROOM_GRACE_MS", 10 * 60 * 1000);
const MAX_IDLE_ROOMS = 200;
const ROOM_SWEEP_INTERVAL_MS = positiveDurationFromEnv(
  "VEKTOR_YJS_ROOM_SWEEP_INTERVAL_MS",
  60 * 1000,
);

function roomIsIdle(room: YRoom): boolean {
  return room.clients.size === 0 && room.presences.size === 0 && !room.loading;
}

export function sweepIdleYRooms(now = Date.now()): number {
  const idle: Array<{ key: string; idleSince: number }> = [];
  for (const [key, room] of yRooms) {
    if (!roomIsIdle(room)) {
      room.idleSince = undefined;
      continue;
    }
    if (room.idleSince === undefined) room.idleSince = now;
    idle.push({ key, idleSince: room.idleSince });
  }

  let dropped = 0;
  for (const { key, idleSince } of idle) {
    if (now - idleSince >= ROOM_GRACE_MS) {
      yRooms.delete(key);
      dropped++;
    }
  }

  const surviving = idle
    .filter(({ key }) => yRooms.has(key))
    .sort((a, b) => a.idleSince - b.idleSince);
  for (const { key } of surviving.slice(
    0,
    Math.max(0, surviving.length - MAX_IDLE_ROOMS),
  )) {
    yRooms.delete(key);
    dropped++;
  }
  return dropped;
}

export function startYRoomSweep(): () => void {
  return every(ROOM_SWEEP_INTERVAL_MS, () => sweepIdleYRooms());
}

export function retireYRoom(docSerializer: DocSerializer, key: string): void {
  void settledPersist(docSerializer, key).then(() => {
    const room = yRooms.get(key);
    if (!room || !roomIsIdle(room)) return;
    room.idleSince = Date.now();
    sweepIdleYRooms();
  });
}

export function scheduleYRoomDraftPersist(
  docSerializer: DocSerializer,
  key: string,
  editorId?: string,
): void {
  const existing = persistTimers.get(key);
  if (existing) clearTimeout(existing);

  const room = yRooms.get(key);
  if (editorId && room) {
    room.lastEditorId = editorId;
  }
  const sinceLast = room?.lastPersistAt
    ? Date.now() - room.lastPersistAt
    : Number.POSITIVE_INFINITY;
  const delay = Math.max(PERSIST_DEBOUNCE_MS, MIN_PERSIST_INTERVAL_MS - sinceLast);

  const timer = setTimeout(() => {
    persistTimers.delete(key);
    persistYRoomDraftBestEffort(docSerializer, key);
  }, delay);
  timer.unref?.();
  persistTimers.set(key, timer);
}

const AGENT_CLIENT_ID = "agent";
const AGENT_PRESENCE_USER: PresenceUser = {
  id: "agent",
  name: "Agent",
  color: "#8b5cf6",
};
const AGENT_PRESENCE_TTL_MS = 10_000;
const agentPresenceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearAgentPresence(
  docSerializer: DocSerializer,
  key: string,
  documentId: string,
): void {
  agentPresenceTimers.delete(key);
  const room = yRooms.get(key);
  if (!room?.presences.has(AGENT_CLIENT_ID)) return;

  room.presences.delete(AGENT_CLIENT_ID);
  broadcastToRoom(
    room,
    wsEncode(WsMsgType.PresenceLeave, {
      room: documentId,
      clientId: AGENT_CLIENT_ID,
      timestamp: new Date().toISOString(),
    }),
  );

  if (room.clients.size === 0 && room.presences.size === 0) {
    retireYRoom(docSerializer, key);
  }
}

function setAgentPresence(
  docSerializer: DocSerializer,
  key: string,
  documentId: string,
  room: YRoom,
  state: unknown,
): void {
  try {
    const presence: PresenceEnvelope = {
      room: documentId,
      clientId: AGENT_CLIENT_ID,
      user: AGENT_PRESENCE_USER,
      state,
      updatedAt: new Date().toISOString(),
    };

    room.presences.set(AGENT_CLIENT_ID, presence);
    broadcastToRoom(room, wsEncode(WsMsgType.PresenceUpdate, { presence }));

    const existingTimer = agentPresenceTimers.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(
      () => clearAgentPresence(docSerializer, key, documentId),
      AGENT_PRESENCE_TTL_MS,
    );
    timer.unref?.();
    agentPresenceTimers.set(key, timer);
  } catch {}
}

function broadcastAgentPresenceRange(
  docSerializer: DocSerializer,
  key: string,
  documentId: string,
  room: YRoom,
  doc: Y.Doc,
  anchorIndex: number,
  headIndex: number,
): void {
  try {
    const fragment = doc.getXmlFragment("default");
    const clamp = (index: number) => Math.min(Math.max(index, 0), fragment.length);
    const toJson = (index: number) =>
      Y.relativePositionToJSON(
        Y.createRelativePositionFromTypeIndex(fragment, clamp(index)),
      );

    setAgentPresence(docSerializer, key, documentId, room, {
      kind: "editor",
      focused: true,
      selection: { anchor: toJson(anchorIndex), head: toJson(headIndex) },
    });
  } catch {}
}

type CanvasShapePosition = { id: string; x: number; y: number };

function broadcastCanvasAgentPresence(
  docSerializer: DocSerializer,
  key: string,
  documentId: string,
  room: YRoom,
  changed: CanvasShapePosition[],
): void {
  if (changed.length === 0) return;
  const last = changed.at(-1);
  if (!last) return;
  setAgentPresence(docSerializer, key, documentId, room, {
    kind: "canvas",
    pointer: { x: last.x, y: last.y },
    view: { x: last.x, y: last.y, scale: 1 },
    selectionIds: changed.map((shape) => shape.id),
    focusedNodeId: last.id,
    activeTool: null,
  });
}

export function showAgentOnCanvas(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
  shapes: readonly { id?: unknown; frame?: unknown }[],
): void {
  const changed = shapes.map((shape) => {
    const frame =
      shape.frame && typeof shape.frame === "object"
        ? (shape.frame as Record<string, unknown>)
        : {};
    return {
      id: String(shape.id),
      x: typeof frame.x === "number" ? frame.x : 0,
      y: typeof frame.y === "number" ? frame.y : 0,
    };
  });
  broadcastCanvasAgentPresence(
    docSerializer,
    roomKey(spaceId, documentId),
    documentId,
    getRoom(spaceId, documentId),
    changed,
  );
}

function asBlockSpliceInsert(
  operations: EditOperation[] | undefined,
): { position: "start" | "end"; content: string } | null {
  if (operations?.length !== 1) return null;
  const op = operations[0];
  if (op?.op !== "insert") return null;
  if (op.line === "$") return { position: "end", content: op.content };
  if (op.line === "1") return { position: "start", content: op.content };
  return null;
}

function spliceBlocks(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
  room: YRoom,
  doc: Y.Doc,
  from: number,
  remove: number,
  blocks: DocNode[],
  onUpdate: (update: Uint8Array) => void,
): void {
  const fragment = doc.getXmlFragment("default");
  const inserted = docNodesToY(blocks);

  doc.on("update", onUpdate);
  try {
    doc.transact(() => {
      if (remove > 0) fragment.delete(from, remove);
      if (inserted.length > 0) fragment.insert(from, inserted);
    }, "server-edit");
  } finally {
    doc.off("update", onUpdate);
  }

  broadcastAgentPresenceRange(
    docSerializer,
    roomKey(spaceId, documentId),
    documentId,
    room,
    doc,
    from,
    from + inserted.length,
  );
}

function applyBlockSpliceInsert(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
  room: YRoom,
  doc: Y.Doc,
  splice: { position: "start" | "end"; content: string },
  onUpdate: (update: Uint8Array) => void,
): boolean {
  const blocks = htmlToDoc(sanitizeDocumentHtml(splice.content)).content ?? [];
  if (blocks.length === 0) return false;

  const insertIndex =
    splice.position === "end" ? doc.getXmlFragment("default").length : 0;
  spliceBlocks(
    docSerializer,
    spaceId,
    documentId,
    room,
    doc,
    insertIndex,
    0,
    blocks,
    onUpdate,
  );
  return true;
}

function changedBlockRange(
  before: string[],
  next: DocNode[],
): { from: number; remove: number; blocks: DocNode[] } {
  const after = next.map((node) => nodeToHtml(node));

  let prefix = 0;
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    from: prefix,
    remove: before.length - prefix - suffix,
    blocks: next.slice(prefix, after.length - suffix),
  };
}

export async function transformDocumentContent(
  docSerializer: DocSerializer,
  spaceId: string,
  documentId: string,
  transform: (content: string) => string,
  operations?: EditOperation[],
): Promise<{ content: string; live: boolean } | null> {
  const dbDoc = await invoke(spaceId, "documents.get", { id: documentId });
  if (!dbDoc) {
    return null;
  }

  if (documentIsReadonly(dbDoc)) {
    throw new Error("Cannot edit readonly document");
  }

  if (dbDoc.type === "canvas") {
    const before = await readCanvasSnapshot(spaceId, documentId);
    let next: { shapes?: unknown; strokes?: unknown };
    try {
      next = parseCanvasSnapshot(transform(JSON.stringify(before, null, 2)));
    } catch {
      throw new Error("canvas edit must produce valid JSON");
    }
    const changed = new Set(
      await writeCanvasSnapshot(spaceId, documentId, next, { source: "ai" }),
    );
    const after = await readCanvasSnapshot(spaceId, documentId);
    showAgentOnCanvas(
      docSerializer,
      spaceId,
      documentId,
      after.shapes.filter((shape) => changed.has(String(shape.id))),
    );
    return { content: JSON.stringify(after), live: true };
  }

  const format = collaborationContentFormat(dbDoc.type);

  const room = yRooms.get(roomKey(spaceId, documentId));
  if (!room?.doc) {
    const persisted =
      (await invoke(spaceId, "documents.content", { id: documentId })) ?? "";
    const skipNormalize =
      format !== "html" ||
      isJsonContent(persisted) ||
      asBlockSpliceInsert(operations) !== null;
    const base = skipNormalize ? persisted : normalizeHtmlContent(persisted);
    const transformed = transform(base);
    return {
      content: format === "html" ? sanitizeDocumentHtml(transformed) : transformed,
      live: false,
    };
  }

  if (room.writeBlocked) {
    throw new Error("Cannot edit readonly document");
  }

  const content = await editLiveDocument(
    docSerializer,
    { spaceId, documentId, room, doc: room.doc, format },
    transform,
    operations,
  );
  keepRoom(spaceId, documentId, content, Y.encodeStateAsUpdate(room.doc));
  return { content, live: true };
}

/** Changes only the blocks the edit touches, and returns the content that results. */
async function editLiveDocument(
  docSerializer: DocSerializer,
  live: {
    spaceId: string;
    documentId: string;
    room: YRoom;
    doc: Y.Doc;
    format: CollaborationContentFormat;
  },
  transform: (content: string) => string,
  operations?: EditOperation[],
): Promise<string> {
  const { spaceId, documentId, room, doc, format } = live;
  const updates: Uint8Array[] = [];
  const captureUpdate = (update: Uint8Array) => updates.push(update);

  if (format === "source-code") {
    const transformed = transform(contentFromDoc(format, doc));

    doc.on("update", captureUpdate);
    try {
      doc.transact(() => {
        applyDocToFragment(
          doc.getXmlFragment("default"),
          docNodeFromContent(format, transformed),
        );
      }, "server-edit");
    } finally {
      doc.off("update", captureUpdate);
    }

    for (const update of updates) {
      broadcastToRoom(room, wsEncodeYjsUpdate(documentId, update));
    }

    return contentFromDoc(format, doc);
  }

  const splice = asBlockSpliceInsert(operations);
  if (
    splice &&
    applyBlockSpliceInsert(
      docSerializer,
      spaceId,
      documentId,
      room,
      doc,
      splice,
      captureUpdate,
    )
  ) {
    for (const update of updates) {
      broadcastToRoom(room, wsEncodeYjsUpdate(documentId, update));
    }
    return docSerializer.serialize(format, doc);
  }

  const currentBlocks = fragmentToNodes(doc.getXmlFragment("default")).map(nodeToHtml);
  const transformed = transform(currentBlocks.join("\n"));
  const nextHtml = format === "html" ? sanitizeDocumentHtml(transformed) : transformed;
  const { from, remove, blocks } = changedBlockRange(
    currentBlocks,
    htmlToDoc(nextHtml).content ?? [],
  );

  if (remove > 0 || blocks.length > 0) {
    spliceBlocks(
      docSerializer,
      spaceId,
      documentId,
      room,
      doc,
      from,
      remove,
      blocks,
      captureUpdate,
    );
  }

  for (const update of updates) {
    broadcastToRoom(room, wsEncodeYjsUpdate(documentId, update));
  }

  return docSerializer.serialize(format, doc);
}
