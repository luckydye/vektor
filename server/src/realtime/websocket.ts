import { subscribeToAuthorizationChanges } from "#acl/events.ts";
import { isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { resolveRequestIdentity } from "#acl/session.ts";
import { isNoAuthMode } from "#config";
import { openSpaceStore } from "#db/client/store.ts";
import { getExtension } from "#db/space/extensions.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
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

interface FrameHandler {
  handle(type: WsMsgType, payload: Uint8Array): Promise<boolean>;
  revalidate(): Promise<void>;
  close(): void;
}

async function authorizePresenceRoom(
  platform: Platform,
  spaceId: string,
  userId: string | null,
  room: string,
): Promise<PresenceRoomAccess> {
  const extensionId = extensionIdFromPresenceRoom(room);
  if (extensionId !== null) {
    if (!extensionId) return "denied";
    try {
      const store = await openSpaceStore(platform, spaceId);
      if (!(await getExtension(store, extensionId))) return "denied";
      if (isNoAuthMode()) return "allowed";
      await verifyAccess(
        platform,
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
      platform,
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

async function authenticateConnection(
  platform: Platform,
  websocket: RealtimeSocket,
  headers: Headers,
  spaceId: string,
): Promise<RealtimeIdentity | null> {
  const { user } = await resolveRequestIdentity(platform, headers);

  if (!user) {
    try {
      await verifyAccess(
        platform,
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

  if (isNoAuthMode()) return { userId: user.id };

  try {
    await verifyAccess(
      platform,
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

export interface RealtimeConnection {
  message(frame: Uint8Array): Promise<void>;
  close(): void;
}

export async function acceptRealtimeConnection(
  platform: Platform,
  websocket: RealtimeSocket,
  headers: Headers,
  spaceId: string,
): Promise<RealtimeConnection | null> {
  const identity = await authenticateConnection(platform, websocket, headers, spaceId);
  if (identity === null) return null;
  const { userId } = identity;

  const yjs = new YjsConnection(platform, spaceId, userId, websocket);
  const canvas = new CanvasConnection(platform, spaceId, userId, websocket);
  const handlers: FrameHandler[] = [
    new TopicSubscriptions(platform, spaceId, userId, websocket),
    yjs,
    canvas,
    new PresenceConnection(platform, spaceId, websocket, {
      authorizeRoom: (room) => authorizePresenceRoom(platform, spaceId, userId, room),
      holdsYjsRoom: (room) => yjs.holdsRoom(room) || canvas.holdsRoom(room),
    }),
  ];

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
        platform,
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
  const scheduleRevalidation = (): void => {
    pendingRevalidation = pendingRevalidation
      .then(() => requestScope.within(revalidateConnection))
      .catch((error) => {
        appLogger.warn("Failed to re-authorize realtime connection", { error, spaceId });
      });
  };
  const offAuthorizationChanges = subscribeToAuthorizationChanges((change) => {
    if (change.spaceId !== spaceId && change.userId !== userId) return;

    websocket.send(
      wsEncode(WsMsgType.AccessChanged, { scope: "space", access: "refresh" }),
    );
    noteAclChange(spaceId);
    scheduleRevalidation();
  });

  const message = async (frame: Uint8Array): Promise<void> => {
    let frameType: WsMsgType | null = null;
    try {
      const { type, payload } = wsDecode(frame);
      frameType = type;

      if (type === WsMsgType.Ping) {
        websocket.send(wsEncode(WsMsgType.Pong, {}));
        scheduleRevalidation();
        return;
      }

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

  return {
    message: (frame) => requestScope.within(() => message(frame)),
    close() {
      offAuthorizationChanges();
      for (const handler of handlers) handler.close();
      appLogger.info("Realtime WebSocket connection closed", { spaceId });
    },
  };
}
