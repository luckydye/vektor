import type { DocSerializer } from "#services/services.ts";
import {
  type PresenceEnvelope,
  type PresenceJoinPayload,
  type PresenceLeavePayload,
  type PresenceUpdatePayload,
  type RealtimeErrorPayload,
  type RealtimeSocket,
  WsMsgType,
  wsDecodeJson,
  wsEncode,
} from "./protocol.ts";
import { getRoom, retireYRoom, type YRoom, yRooms } from "./yjsRooms.ts";

function broadcastPresence(
  room: YRoom,
  sender: RealtimeSocket,
  type: WsMsgType,
  payload: object,
): void {
  const frame = wsEncode(type, payload);
  for (const client of room.clients) {
    if (client === sender || client.readyState !== 1) {
      continue;
    }
    client.send(frame);
  }
}

export type PresenceRoomAccess = "allowed" | "denied" | "unknown";

interface PresenceConnectionHooks {
  authorizeRoom: (room: string) => Promise<PresenceRoomAccess>;
  holdsYjsRoom: (room: string) => boolean;
}

type KeptPresence = Pick<PresenceEnvelope, "room" | "clientId" | "user">;

export class PresenceConnection {
  private readonly joinedRooms = new Map<string, Set<string>>();

  constructor(
    readonly docSerializer: DocSerializer,
    private readonly spaceId: string,
    private readonly websocket: RealtimeSocket,
    private readonly hooks: PresenceConnectionHooks,
  ) {}

  async handle(type: WsMsgType, payload: Uint8Array): Promise<boolean> {
    if (type === WsMsgType.PresenceJoin) {
      await this.join(wsDecodeJson<PresenceJoinPayload>(payload));
      return true;
    }

    if (type === WsMsgType.PresenceUpdate) {
      await this.update(wsDecodeJson<PresenceUpdatePayload>(payload));
      return true;
    }

    if (type === WsMsgType.PresenceLeave) {
      this.leave(wsDecodeJson<PresenceLeavePayload>(payload));
      return true;
    }

    return false;
  }

  /** Leaves out cursors, which change too often to keep. */
  state(): KeptPresence[] {
    return [...this.joinedRooms].flatMap(([roomKey, clientIds]) =>
      [...clientIds].flatMap((clientId) => {
        const presence = yRooms.get(roomKey)?.presences.get(clientId);
        return presence ? [{ room: presence.room, clientId, user: presence.user }] : [];
      }),
    );
  }

  restore(presences: KeptPresence[]): void {
    for (const presence of presences) this.enter(presence, null);
  }

  close(): void {
    for (const roomKey of [...this.joinedRooms.keys()]) {
      this.leaveRoomEntirely(roomKey);
    }
  }

  async revalidate(): Promise<void> {
    for (const roomKey of [...this.joinedRooms.keys()]) {
      if ((await this.hooks.authorizeRoom(this.roomIdOf(roomKey))) !== "denied") {
        continue;
      }
      this.leaveRoomEntirely(roomKey);
    }
  }

  private roomIdOf(roomKey: string): string {
    return roomKey.slice(this.spaceId.length + 1);
  }

  private leaveRoomEntirely(roomKey: string): void {
    const clientIds = this.joinedRooms.get(roomKey);
    this.joinedRooms.delete(roomKey);
    const room = yRooms.get(roomKey);
    if (!room || !clientIds) {
      return;
    }

    const roomId = this.roomIdOf(roomKey);
    for (const clientId of clientIds) {
      room.presences.delete(clientId);
      broadcastPresence(room, this.websocket, WsMsgType.PresenceLeave, {
        room: roomId,
        clientId,
        timestamp: new Date().toISOString(),
      });
    }

    if (!this.hooks.holdsYjsRoom(roomId)) {
      room.clients.delete(this.websocket);
    }
    if (room.clients.size === 0 && room.presences.size === 0) {
      retireYRoom(this.docSerializer, roomKey);
    }
  }

  private async join(join: PresenceJoinPayload): Promise<void> {
    if ((await this.hooks.authorizeRoom(join.room)) !== "allowed") {
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "You do not have access to this document",
          scope: "presence-join",
          room: join.room,
        } satisfies RealtimeErrorPayload),
      );
      return;
    }

    const { room, presence } = this.enter(join, join.state ?? null);
    this.websocket.send(
      wsEncode(WsMsgType.PresenceSnapshot, {
        room: join.room,
        presences: [...room.presences.values()],
      }),
    );
    broadcastPresence(room, this.websocket, WsMsgType.PresenceUpdate, { presence });
  }

  private enter({ room: roomId, clientId, user }: KeptPresence, state: unknown) {
    const roomKey = `${this.spaceId}:${roomId}`;
    const room = getRoom(this.spaceId, roomId);
    room.clients.add(this.websocket);
    const updatedAt = new Date().toISOString();
    const presence: PresenceEnvelope = { room: roomId, clientId, user, state, updatedAt };
    room.presences.set(clientId, presence);

    const clientIds = this.joinedRooms.get(roomKey) ?? new Set<string>();
    clientIds.add(clientId);
    this.joinedRooms.set(roomKey, clientIds);
    return { room, presence };
  }

  private async update(update: PresenceUpdatePayload): Promise<void> {
    const roomKey = `${this.spaceId}:${update.room}`;
    if (!this.joinedRooms.get(roomKey)?.has(update.clientId)) {
      return;
    }

    const room = yRooms.get(roomKey);
    const existingPresence = room?.presences.get(update.clientId);
    if (!room || !existingPresence) {
      return;
    }

    const presence: PresenceEnvelope = {
      ...existingPresence,
      state: update.state,
      updatedAt: new Date().toISOString(),
    };
    room.presences.set(update.clientId, presence);
    broadcastPresence(room, this.websocket, WsMsgType.PresenceUpdate, { presence });
  }

  private leave(leave: PresenceLeavePayload): void {
    const roomKey = `${this.spaceId}:${leave.room}`;
    if (!this.joinedRooms.get(roomKey)?.has(leave.clientId)) {
      return;
    }

    const room = yRooms.get(roomKey);
    if (!room) {
      return;
    }

    room.presences.delete(leave.clientId);
    this.joinedRooms.get(roomKey)?.delete(leave.clientId);
    broadcastPresence(room, this.websocket, WsMsgType.PresenceLeave, {
      room: leave.room,
      clientId: leave.clientId,
      timestamp: new Date().toISOString(),
    });

    if (room.clients.size === 0 && room.presences.size === 0) {
      retireYRoom(this.docSerializer, roomKey);
    }
  }
}
