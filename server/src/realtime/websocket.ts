import { subscribeToAuthorizationChanges } from "#acl/events.ts";
import { isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { getExtension } from "#extensions/store.ts";
import { appLogger } from "#observability/logger.ts";
import type { AccessServices, Services } from "#services/services.ts";
import { requestScope } from "#utils/requestScope.ts";
import { CanvasConnection } from "./canvasConnection.ts";
import { PresenceConnection, type PresenceRoomAccess } from "./presence.ts";
import {
  extensionIdFromPresenceRoom,
  type RealtimeErrorPayload,
  type RealtimeSocket,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_UNAUTHORIZED,
  WsMsgType,
  wsDecode,
  wsEncode,
  wsMsgTypeName,
} from "./protocol.ts";
import { TopicSubscriptions } from "./subscriptions.ts";
import { noteAclChange, YjsConnection } from "./yjsConnection.ts";

async function authorizePresenceRoom(
  services: AccessServices,
  spaceId: string,
  userId: string | null,
  room: string,
): Promise<PresenceRoomAccess> {
  const extensionId = extensionIdFromPresenceRoom(room);
  if (extensionId !== null) {
    if (!extensionId) return "denied";
    try {
      if (!(await getExtension(spaceId, extensionId))) return "denied";
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.EXTENSION, id: extensionId },
        userId,
        Permission.VIEWER,
      );
      return "allowed";
    } catch (error) {
      return isAccessDenied(error) ? "denied" : "unknown";
    }
  }

  try {
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: room },
      userId,
      Permission.VIEWER,
    );
    return "allowed";
  } catch (error) {
    return isAccessDenied(error) ? "denied" : "unknown";
  }
}

interface RealtimeIdentity {
  userId: string | null;
}

function refuseConnection(
  websocket: RealtimeSocket,
  spaceId: string,
  message: "Unauthorized" | "Forbidden",
  code: typeof WS_CLOSE_UNAUTHORIZED | typeof WS_CLOSE_FORBIDDEN,
  error: unknown,
): null {
  websocket.send(wsEncode(WsMsgType.Error, { message }));
  if (isAccessDenied(error)) {
    websocket.close(code, message);
  } else {
    appLogger.warn("Could not authorize a realtime connection", { error, spaceId });
    websocket.close();
  }
  return null;
}

/** Closes the socket and returns null if whoever opened it may not see the space. */
export async function authenticateConnection(
  services: AccessServices,
  websocket: RealtimeSocket,
  headers: Headers,
  spaceId: string,
): Promise<RealtimeIdentity | null> {
  const { user } = await services.identity.resolve(headers);

  if (!user) {
    try {
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        null,
        Permission.VIEWER,
      );
    } catch (error) {
      return refuseConnection(
        websocket,
        spaceId,
        "Unauthorized",
        WS_CLOSE_UNAUTHORIZED,
        error,
      );
    }
    return { userId: null };
  }

  try {
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId, anyGrantInSpace: true },
      user.id,
      Permission.VIEWER,
    );
  } catch (error) {
    return refuseConnection(websocket, spaceId, "Forbidden", WS_CLOSE_FORBIDDEN, error);
  }

  return { userId: user.id };
}

export type RealtimeConnection = ReturnType<typeof openRealtimeConnection>;

/** Serves a socket whose user is known. */
export function openRealtimeConnection(
  services: Pick<Services, "authDb" | "docSerializer" | "identity">,
  websocket: RealtimeSocket,
  userId: string | null,
  spaceId: string,
  onRevalidated: () => void = () => {},
) {
  const topics = new TopicSubscriptions(services, spaceId, userId, websocket);
  const yjs = new YjsConnection(services, spaceId, userId, websocket);
  const canvas = new CanvasConnection(services, spaceId, userId, websocket);
  const presence = new PresenceConnection(services.docSerializer, spaceId, websocket, {
    authorizeRoom: (room) => authorizePresenceRoom(services, spaceId, userId, room),
    holdsYjsRoom: (room) => yjs.holdsRoom(room) || canvas.holdsRoom(room),
  });
  const handlers = [topics, yjs, canvas, presence];

  const closeForbidden = (): void => {
    websocket.send(wsEncode(WsMsgType.AccessChanged, { scope: "space", access: "none" }));
    websocket.send(wsEncode(WsMsgType.Error, { message: "Forbidden" }));
    for (const handler of handlers) handler.close();
    websocket.close(WS_CLOSE_FORBIDDEN, "Forbidden");
    appLogger.info("Closed realtime connection whose space access was revoked", {
      spaceId,
    });
  };

  const revalidateConnection = async (): Promise<void> => {
    if (websocket.readyState !== 1) return;

    try {
      await verifyAccess(
        services,
        spaceId,
        userId === null
          ? { type: ResourceType.SPACE, id: spaceId }
          : { type: ResourceType.SPACE, id: spaceId, anyGrantInSpace: true },
        userId,
        Permission.VIEWER,
      );
    } catch (error) {
      if (!isAccessDenied(error)) {
        appLogger.warn("Could not re-authorize a realtime connection; keeping it", {
          error,
          spaceId,
        });
        return;
      }
      closeForbidden();
      return;
    }

    for (const handler of handlers) {
      try {
        await handler.revalidate();
      } catch (error) {
        appLogger.warn("Failed to re-authorize part of a realtime connection", {
          error,
          spaceId,
        });
      }
    }
  };

  let pendingRevalidation: Promise<void> = Promise.resolve();
  const revalidate = (): Promise<void> => {
    pendingRevalidation = pendingRevalidation
      .then(() => requestScope.within(revalidateConnection))
      .then(onRevalidated)
      .catch((error) => {
        appLogger.warn("Failed to re-authorize realtime connection", { error, spaceId });
      });
    return pendingRevalidation;
  };
  const offAuthorizationChanges = subscribeToAuthorizationChanges((change) => {
    if (change.spaceId !== spaceId && change.userId !== userId) return;

    websocket.send(
      wsEncode(WsMsgType.AccessChanged, { scope: "space", access: "refresh" }),
    );
    noteAclChange(spaceId);
    void revalidate();
  });

  const message = async (frame: Uint8Array): Promise<void> => {
    let frameType: WsMsgType | null = null;
    try {
      const { type, payload } = wsDecode(frame);
      frameType = type;

      for (const handler of handlers) {
        if (await handler.handle(type, payload)) return;
      }

      throw new Error("Unsupported message type");
    } catch (error) {
      const frame = wsMsgTypeName(frameType);
      appLogger.warn("Failed to handle realtime message", { error, spaceId, frame });
      websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "Invalid message",
          scope: "frame",
          frame,
        } satisfies RealtimeErrorPayload),
      );
    }
  };

  /** Stops listening, without telling anyone that the connection is gone. */
  const detach = (): void => {
    offAuthorizationChanges();
    topics.close();
  };

  return {
    message: (frame: Uint8Array) => requestScope.within(() => message(frame)),
    revalidate,
    /** What `restore` needs to continue the connection after the server forgot it. */
    state: () => ({
      topics: topics.state(),
      documents: yjs.state(),
      canvases: canvas.state(),
      presences: presence.state(),
    }),
    async restore(state: RealtimeConnectionState): Promise<void> {
      topics.restore(state.topics);
      canvas.restore(state.canvases);
      presence.restore(state.presences);
      await yjs.restore(state.documents);
    },
    detach,
    close(): void {
      detach();
      for (const handler of handlers) handler.close();
      appLogger.info("Realtime WebSocket connection closed", { spaceId });
    },
  };
}

export interface RealtimeConnectionState {
  topics: ReturnType<TopicSubscriptions["state"]>;
  documents: ReturnType<YjsConnection["state"]>;
  canvases: ReturnType<CanvasConnection["state"]>;
  presences: ReturnType<PresenceConnection["state"]>;
}

/** Twice the client's ping interval and some more, for tabs whose timers are throttled. */
export const IDLE_TIMEOUT_MS = 90_000;
