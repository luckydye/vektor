import * as Y from "yjs";
import { isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { invoke } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import { tracedSync } from "#observability/trace.ts";
import type { AccessServices, Services } from "#services/services.ts";
import {
  encodeBase64,
  type RealtimeErrorPayload,
  type RealtimeSocket,
  WsMsgType,
  wsDecodeJson,
  wsDecodeYjsUpdate,
  wsEncode,
  wsEncodeYjsSyncRequest,
  wsEncodeYjsUpdate,
  type YjsJoinPayload,
  type YjsPersistedPayload,
  type YjsRoomGenerationPayload,
} from "./protocol.ts";
import {
  ensureRoomDoc,
  getRoom,
  persistYRoomDraftBestEffort,
  retireYRoom,
  scheduleYRoomDraftPersist,
  yRooms,
} from "./yjsRooms.ts";

type RoomAccess = "edit" | "view" | "none" | "unknown";

interface JoinedRoom {
  canEdit: boolean;
  verifiedAt: number;
  aclVersion: number;
  generation: string;
}

type KeptDocument = Pick<JoinedRoom, "canEdit" | "generation"> & { documentId: string };

export const ROOM_AUTH_TTL_MS = 5_000;

const aclVersions = new Map<string, number>();

export function noteAclChange(spaceId: string): void {
  aclVersions.set(spaceId, (aclVersions.get(spaceId) ?? 0) + 1);
}

export function aclVersion(spaceId: string): number {
  return aclVersions.get(spaceId) ?? 0;
}

export async function authorizeDocumentRoom(
  services: AccessServices,
  spaceId: string,
  userId: string | null,
  documentId: string,
): Promise<{ access: RoomAccess; checkedAt: number; version: number }> {
  while (true) {
    const version = aclVersion(spaceId);
    const checkedAt = Date.now();
    const access = await documentRoomAccess(services, spaceId, userId, documentId);
    if (version === aclVersion(spaceId)) {
      return { access, checkedAt, version };
    }
  }
}

async function documentRoomAccess(
  services: AccessServices,
  spaceId: string,
  userId: string | null,
  documentId: string,
): Promise<RoomAccess> {
  const asEditor = await holdsRole(
    services,
    spaceId,
    userId,
    documentId,
    Permission.EDITOR,
  );
  if (asEditor === "unknown") return "unknown";
  if (asEditor === "held") {
    try {
      return (await invoke(spaceId, "documents.isReadonly", {
        id: documentId,
      }))
        ? "view"
        : "edit";
    } catch {
      return "unknown";
    }
  }

  const asViewer = await holdsRole(
    services,
    spaceId,
    userId,
    documentId,
    Permission.VIEWER,
  );
  if (asViewer === "unknown") return "unknown";
  return asViewer === "held" ? "view" : "none";
}

async function holdsRole(
  services: AccessServices,
  spaceId: string,
  userId: string | null,
  documentId: string,
  role: Permission,
): Promise<"held" | "denied" | "unknown"> {
  try {
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      userId,
      role,
    );
    return "held";
  } catch (error) {
    return isAccessDenied(error) ? "denied" : "unknown";
  }
}

function decodeStateVector(encoded: string | undefined): Uint8Array | null {
  if (!encoded) return null;
  try {
    const bytes = Buffer.from(encoded, "base64");
    return bytes.length > 0 ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

export class YjsConnection {
  private readonly joinedRooms = new Map<string, JoinedRoom>();

  constructor(
    readonly services: Pick<Services, "authDb" | "docSerializer" | "identity">,
    private readonly spaceId: string,
    private readonly userId: string | null,
    private readonly websocket: RealtimeSocket,
  ) {}

  async handle(type: WsMsgType, payload: Uint8Array): Promise<boolean> {
    if (type === WsMsgType.YjsJoin) {
      const join = wsDecodeJson<YjsJoinPayload>(payload);
      await this.join(
        join.documentId,
        join.generation,
        decodeStateVector(join.stateVector),
      );
      return true;
    }

    if (type === WsMsgType.YjsUpdate) {
      const { documentId, update } = wsDecodeYjsUpdate(payload);
      await this.applyUpdate(documentId, update);
      return true;
    }

    return false;
  }

  state(): KeptDocument[] {
    return [...this.joinedRooms].map(([roomKey, { canEdit, generation }]) => ({
      documentId: roomKey.slice(this.spaceId.length + 1),
      canEdit,
      generation,
    }));
  }

  async restore(documents: KeptDocument[]): Promise<void> {
    for (const { documentId, canEdit, generation } of documents) {
      const doc = await ensureRoomDoc(
        this.services.docSerializer,
        this.spaceId,
        documentId,
      );
      const room = getRoom(this.spaceId, documentId);
      if (room.generation !== generation) {
        this.reset(documentId, room.generation);
        continue;
      }
      room.clients.add(this.websocket);
      this.joinedRooms.set(`${this.spaceId}:${documentId}`, {
        canEdit,
        verifiedAt: 0,
        aclVersion: aclVersion(this.spaceId),
        generation,
      });
      // Edits that were not stored yet are gone here if the server crashed instead of falling asleep.
      this.websocket.send(wsEncodeYjsSyncRequest(documentId, Y.encodeStateVector(doc)));
    }
  }

  private reset(documentId: string, generation: string): void {
    this.websocket.send(
      wsEncode(WsMsgType.YjsReset, {
        documentId,
        generation,
      } satisfies YjsRoomGenerationPayload),
    );
  }

  close(): void {
    for (const roomKey of [...this.joinedRooms.keys()]) {
      this.leaveRoom(roomKey);
    }
  }

  async revalidate(): Promise<void> {
    for (const roomKey of [...this.joinedRooms.keys()]) {
      await this.revalidateRoom(roomKey);
    }
  }

  holdsRoom(documentId: string): boolean {
    return this.joinedRooms.has(`${this.spaceId}:${documentId}`);
  }

  private async join(
    documentId: string,
    clientGeneration: string | undefined,
    clientStateVector: Uint8Array | null,
  ): Promise<void> {
    const { access, checkedAt, version } = await authorizeDocumentRoom(
      this.services,
      this.spaceId,
      this.userId,
      documentId,
    );
    if (access !== "edit" && access !== "view") {
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "You do not have access to this document",
          scope: "yjs-join",
          documentId,
        } satisfies RealtimeErrorPayload),
      );
      return;
    }

    const roomKey = `${this.spaceId}:${documentId}`;
    let doc: Awaited<ReturnType<typeof ensureRoomDoc>>;
    try {
      doc = await ensureRoomDoc(this.services.docSerializer, this.spaceId, documentId);
    } catch (error) {
      appLogger.error("Failed to load a document into its room", {
        error,
        spaceId: this.spaceId,
        documentId,
      });
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "This document could not be loaded",
          scope: "yjs-join",
          documentId,
        } satisfies RealtimeErrorPayload),
      );
      return;
    }
    if (this.websocket.readyState !== 1) return;

    const room = getRoom(this.spaceId, documentId);
    const staleGeneration =
      clientGeneration !== undefined && clientGeneration !== room.generation;
    const unversionedHistory = clientStateVector !== null && !clientGeneration;
    if (staleGeneration || unversionedHistory) {
      this.leaveRoom(roomKey);
      this.reset(documentId, room.generation);
      return;
    }

    room.clients.add(this.websocket);
    this.joinedRooms.set(roomKey, {
      canEdit: access === "edit",
      verifiedAt: checkedAt,
      aclVersion: version,
      generation: room.generation,
    });

    if (!room.persisted) throw new Error("A loaded room has no persisted state vector");
    this.websocket.send(
      wsEncode(WsMsgType.YjsJoined, {
        documentId,
        generation: room.generation,
        persisted: encodeBase64(room.persisted),
      } satisfies YjsPersistedPayload),
    );

    const stateUpdate = tracedSync("yjs.encodeState", () =>
      Y.encodeStateAsUpdate(doc, clientStateVector ?? undefined),
    );
    tracedSync("yjs.sendState", () =>
      this.websocket.send(wsEncodeYjsUpdate(documentId, stateUpdate)),
    );

    if (clientStateVector) {
      tracedSync("yjs.sendSyncRequest", () =>
        this.websocket.send(wsEncodeYjsSyncRequest(documentId, Y.encodeStateVector(doc))),
      );
    }
  }

  private async applyUpdate(documentId: string, update: Uint8Array): Promise<void> {
    const roomKey = `${this.spaceId}:${documentId}`;
    let joined = this.joinedRooms.get(roomKey);
    if (!joined) return;

    if (
      joined.aclVersion !== aclVersion(this.spaceId) ||
      Date.now() - joined.verifiedAt >= ROOM_AUTH_TTL_MS
    ) {
      joined = await this.revalidateRoom(roomKey);
    }
    if (!joined) return;
    const room = yRooms.get(roomKey);
    if (!joined.canEdit || room?.writeBlocked) {
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: joined.canEdit
            ? "This document is read-only right now"
            : "You can no longer edit this document",
          scope: "yjs-room",
          documentId,
        } satisfies RealtimeErrorPayload),
      );
      return;
    }
    if (!room?.doc || joined.generation !== room.generation) return;

    const { doc } = room;
    // A client that connects again also sends what the document has already, which is no edit.
    const changes: Uint8Array[] = [];
    const collect = (change: Uint8Array) => changes.push(change);
    doc.on("update", collect);
    try {
      tracedSync("yjs.applyUpdate", () => Y.applyUpdate(doc, update, this.websocket));
    } finally {
      doc.off("update", collect);
    }
    if (changes.length === 0) return;

    scheduleYRoomDraftPersist(
      this.services.docSerializer,
      roomKey,
      this.userId ?? undefined,
    );

    const frame = wsEncodeYjsUpdate(documentId, Y.mergeUpdates(changes));
    tracedSync("yjs.broadcast", () => {
      for (const client of room.clients) {
        if (client !== this.websocket && client.readyState === 1) {
          client.send(frame);
        }
      }
    });
  }

  private async revalidateRoom(roomKey: string): Promise<JoinedRoom | undefined> {
    if (!this.joinedRooms.has(roomKey)) return undefined;

    const documentId = roomKey.slice(this.spaceId.length + 1);
    const { access, checkedAt, version } = await authorizeDocumentRoom(
      this.services,
      this.spaceId,
      this.userId,
      documentId,
    );

    const joined = this.joinedRooms.get(roomKey);
    if (!joined) return undefined;

    if (access === "unknown") {
      appLogger.warn("Could not re-authorize a realtime room; keeping the verdict", {
        spaceId: this.spaceId,
        documentId,
      });
      return joined;
    }

    if (access === "none") {
      this.leaveRoom(roomKey);
      this.websocket.send(
        wsEncode(WsMsgType.AccessChanged, {
          scope: "document",
          resourceId: documentId,
          access: "none",
        }),
      );
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "You no longer have access to this document",
          scope: "yjs-room",
          documentId,
        } satisfies RealtimeErrorPayload),
      );
      appLogger.info("Evicted realtime connection from a room it lost access to", {
        spaceId: this.spaceId,
        documentId,
      });
      return undefined;
    }

    const editAccessChanged = joined.canEdit !== (access === "edit");
    joined.canEdit = access === "edit";
    joined.verifiedAt = checkedAt;
    joined.aclVersion = version;
    if (editAccessChanged) {
      this.websocket.send(
        wsEncode(WsMsgType.AccessChanged, {
          scope: "document",
          resourceId: documentId,
          access,
        }),
      );
    }
    return joined;
  }

  private leaveRoom(roomKey: string): void {
    if (!this.joinedRooms.delete(roomKey)) return;

    const room = yRooms.get(roomKey);
    if (!room) return;

    room.clients.delete(this.websocket);
    if (room.clients.size === 0 && room.presences.size === 0) {
      retireYRoom(this.services.docSerializer, roomKey);
    } else {
      persistYRoomDraftBestEffort(this.services.docSerializer, roomKey);
    }
  }
}
