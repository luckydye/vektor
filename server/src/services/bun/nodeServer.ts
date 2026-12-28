import type { IncomingHttpHeaders, Server } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { CredentialRejectedError } from "#acl/errors.ts";
import { authenticateWithToken, isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { hostServesSocket } from "#api/spaceHost.ts";
import { isNoAuthMode } from "#config";
import { appLogger } from "#observability/logger.ts";
import { openAgentScreen } from "#runners/agents.ts";
import {
  isScreenInputEvent,
  NODE_OFFLINE_AFTER_MS,
  NODE_PING_INTERVAL_MS,
  type NodeHelloFrame,
  type NodeToServerFrame,
  parseFrame,
} from "#runners/nodes/protocol.ts";
import { nodeRegistry } from "#runners/nodes/registry.ts";
import type { AccessServices } from "#services/services.ts";

const NODE_PATH = /^\/nodes\/([^/]+)$/;
const SCREEN_PATH = /^\/screens\/([^/]+)\/([^/]+)$/;
const MAX_VIEWER_BUFFER_BYTES = 8 * 1024 * 1024;

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const WS_CLOSE_UNAUTHORIZED = 4401;
const WS_CLOSE_FORBIDDEN = 4403;

export function isNodeUpgradePath(pathname: string): boolean {
  return NODE_PATH.test(pathname) || SCREEN_PATH.test(pathname);
}

async function authenticateNode(
  services: AccessServices,
  headers: Headers,
  spaceId: string,
): Promise<{ userId: string; recheck: () => Promise<boolean> } | null> {
  if (isNoAuthMode()) {
    const { user } = await services.identity.resolve(headers);
    return user ? { userId: user.id, recheck: async () => true } : null;
  }

  const authorization = headers.get("authorization");
  const check = async () => {
    const result = await authenticateWithToken(services, { authorization }, spaceId);
    if (!result) return null;
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      result.tokenId,
      Permission.OWNER,
    );
    return result.token.createdBy;
  };

  let userId: string | null;
  try {
    userId = await check();
  } catch {
    return null;
  }
  if (!userId) return null;
  return {
    userId,
    recheck: async () => {
      try {
        return (await check()) !== null;
      } catch (error) {
        return !isAccessDenied(error) && !(error instanceof CredentialRejectedError);
      }
    },
  };
}

export function attachNodeWebSocketServer(services: AccessServices, server: Server) {
  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
  });
  const lastSeenAt = new WeakMap<object, number>();
  const rechecks = new WeakMap<object, () => Promise<boolean>>();

  const sweep = setInterval(() => {
    const deadline = Date.now() - NODE_OFFLINE_AFTER_MS;
    for (const client of websocketServer.clients) {
      if ((lastSeenAt.get(client) ?? 0) <= deadline) {
        client.terminate();
        continue;
      }
      client.send(JSON.stringify({ type: "ping" }));
      void rechecks
        .get(client)?.()
        .then((ok) => {
          if (!ok) client.close(WS_CLOSE_UNAUTHORIZED, "Credential revoked");
        });
    }
  }, NODE_PING_INTERVAL_MS);
  sweep.unref?.();

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const screen = url.pathname.match(SCREEN_PATH);
    if (screen) {
      websocketServer.handleUpgrade(request, socket, head, (websocket: WebSocket) => {
        lastSeenAt.set(websocket, Date.now());
        void acceptScreenViewer(
          services,
          websocket,
          request.headers,
          {
            spaceId: decodeURIComponent(screen[1]),
            sessionId: decodeURIComponent(screen[2]),
          },
          () => lastSeenAt.set(websocket, Date.now()),
        ).catch((error: unknown) => {
          appLogger.warn("Could not accept a screen viewer", { error });
          websocket.close();
        });
      });
      return;
    }
    const match = url.pathname.match(NODE_PATH);
    if (!match) return;
    const spaceId = decodeURIComponent(match[1]);

    websocketServer.handleUpgrade(request, socket, head, (websocket: WebSocket) => {
      lastSeenAt.set(websocket, Date.now());
      void acceptNode(services, websocket, request.headers, spaceId, {
        touch: () => lastSeenAt.set(websocket, Date.now()),
        setRecheck: (recheck) => rechecks.set(websocket, recheck),
      }).catch((error: unknown) => {
        appLogger.warn("Could not accept a node connection", { error, spaceId });
        websocket.close();
      });
    });
  });

  return {
    close() {
      clearInterval(sweep);
      websocketServer.close();
      for (const client of websocketServer.clients) client.close();
    },
  };
}

async function acceptNode(
  services: AccessServices,
  websocket: WebSocket,
  rawHeaders: IncomingHttpHeaders,
  spaceId: string,
  hooks: { touch: () => void; setRecheck: (recheck: () => Promise<boolean>) => void },
) {
  const headers = headersOf(rawHeaders);
  const early: string[] = [];
  let handler: ((raw: string) => void) | null = null;
  let media: ((message: Uint8Array) => void) | null = null;
  websocket.on("message", (data: Buffer, isBinary: boolean) => {
    hooks.touch();
    if (isBinary) {
      media?.(data);
      return;
    }
    const raw = data.toString();
    if (handler) handler(raw);
    else early.push(raw);
  });
  let disconnect: (() => void) | null = null;
  let closed = false;
  websocket.on("close", () => {
    closed = true;
    disconnect?.();
  });

  const identity = await authenticateNode(services, headers, spaceId);
  if (!identity) {
    websocket.close(
      isNoAuthMode() ? WS_CLOSE_UNAUTHORIZED : WS_CLOSE_FORBIDDEN,
      "Unauthorized",
    );
    return;
  }
  hooks.setRecheck(identity.recheck);

  let connection: ReturnType<typeof nodeRegistry.connect> | null = null;
  handler = (raw) => {
    const frame = parseFrame<NodeToServerFrame>(raw);
    if (!frame) return;
    if (!connection) {
      if (frame.type !== "hello" || !frame.name || typeof frame.name !== "string") return;
      const hello: NodeHelloFrame = {
        type: "hello",
        name: frame.name.slice(0, 64),
        os: String(frame.os ?? "").slice(0, 64),
        workdir: String(frame.workdir ?? "").slice(0, 512),
        adapters: Array.isArray(frame.adapters)
          ? frame.adapters.filter((a) => typeof a === "string").slice(0, 32)
          : [],
        maxSessions: Math.max(1, Math.min(Number(frame.maxSessions) || 1, 64)),
        shared: frame.shared === true,
      };
      connection = nodeRegistry.connect({ spaceId, userId: identity.userId }, hello, {
        send: (out) => websocket.readyState === 1 && websocket.send(JSON.stringify(out)),
        close: () => websocket.close(),
      });
      disconnect = connection.disconnect;
      media = connection.media;
      if (closed) disconnect();
      return;
    }
    connection.handle(frame);
  };
  for (const raw of early.splice(0)) handler(raw);
}

export function headersOf(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value === "string") headers.set(name, value);
  }
  return headers;
}

async function acceptScreenViewer(
  services: AccessServices,
  websocket: WebSocket,
  rawHeaders: IncomingHttpHeaders,
  scope: { spaceId: string; sessionId: string },
  touch: () => void,
) {
  let closed = false;
  let screen: ReturnType<typeof openAgentScreen> | null = null;
  websocket.on("close", () => {
    closed = true;
    screen?.close();
  });
  websocket.on("message", (data: Buffer, isBinary: boolean) => {
    touch();
    if (isBinary || !screen) return;
    const events = parseFrame<{ type: "input"; events: unknown }>(
      data.toString(),
    )?.events;
    if (Array.isArray(events) && events.every(isScreenInputEvent)) screen.input(events);
  });

  const headers = headersOf(rawHeaders);
  if (!(await hostServesSocket(services, headers, scope.spaceId))) {
    websocket.close(WS_CLOSE_FORBIDDEN, "Forbidden");
    return;
  }
  const { user } = await services.identity.resolve(headers);
  if (!user) {
    websocket.close(WS_CLOSE_UNAUTHORIZED, "Unauthorized");
    return;
  }
  try {
    await verifyAccess(
      services,
      scope.spaceId,
      { type: ResourceType.SPACE, id: scope.spaceId },
      user.id,
      Permission.VIEWER,
    );
  } catch {
    websocket.close(WS_CLOSE_FORBIDDEN, "Forbidden");
    return;
  }
  if (closed) return;
  try {
    screen = openAgentScreen(
      { ...scope, userId: user.id },
      {
        send(bytes) {
          if (websocket.bufferedAmount > MAX_VIEWER_BUFFER_BYTES) {
            screen?.close("The connection is too slow for the screen.");
            return;
          }
          websocket.send(bytes);
        },
        close: (error) => websocket.close(error ? 4000 : 1000, error?.slice(0, 120)),
      },
    );
  } catch (error) {
    websocket.close(4404, error instanceof Error ? error.message.slice(0, 120) : "");
  }
}
