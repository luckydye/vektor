import type { Server } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { hostServesSocket } from "#api/spaceHost.ts";
import { appLogger } from "#observability/logger.ts";
import {
  decrementWebSocketConnections,
  incrementWebSocketConnections,
} from "#observability/metrics.ts";
import { WS_CLOSE_FORBIDDEN, WS_PONG } from "#realtime/protocol.ts";
import {
  authenticateConnection,
  IDLE_TIMEOUT_MS,
  openRealtimeConnection,
} from "#realtime/websocket.ts";
import { headersOf, isNodeUpgradePath } from "#services/bun/nodeServer.ts";
import type { Services } from "#services/services.ts";
import { every } from "#utils/every.ts";

type RealtimeServices = Pick<Services, "authDb" | "docSerializer" | "identity">;

interface RealtimeWebSocketServer {
  close(): void;
}

const IDLE_CHECK_INTERVAL_MS = 30_000;

function toBuffer(rawMessage: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(rawMessage)) return Buffer.concat(rawMessage);
  return Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage);
}

function serveSocket(
  services: RealtimeServices,
  websocket: WebSocket,
  headers: Headers,
  spaceId: string,
): void {
  incrementWebSocketConnections();
  let lastSeenAt = Date.now();
  let ended = false;

  async function accept() {
    try {
      if (!(await hostServesSocket(services, headers, spaceId))) {
        websocket.close(WS_CLOSE_FORBIDDEN, "Forbidden");
        return null;
      }
      const user = await authenticateConnection(services, websocket, headers, spaceId);
      return user && openRealtimeConnection(services, websocket, user.userId, spaceId);
    } catch (error) {
      appLogger.warn("Could not accept a realtime connection", { error, spaceId });
      websocket.close();
      return null;
    }
  }
  // Clients send as soon as the socket opens, so frames wait for authentication instead of being lost.
  const accepting = accept();

  const stopIdleCheck = every(IDLE_CHECK_INTERVAL_MS, () => {
    if (Date.now() - lastSeenAt >= IDLE_TIMEOUT_MS) websocket.close();
  });
  websocket.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    lastSeenAt = Date.now();
    void accepting.then((connection) => {
      if (ended || !connection) return;
      if (isBinary) return connection.message(toBuffer(data));
      websocket.send(WS_PONG);
      return connection.revalidate();
    });
  });
  websocket.once("close", () => {
    ended = true;
    stopIdleCheck();
    decrementWebSocketConnections();
    void accepting.then((connection) => connection?.close());
  });
}

export function attachRealtimeWebSocketServer(
  services: RealtimeServices,
  server: Server,
): RealtimeWebSocketServer {
  const websocketServer = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const match = url.pathname.match(/^\/events\/([^/]+)$/);
    if (!match) {
      if (!isNodeUpgradePath(url.pathname)) socket.destroy();
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (websocket) =>
      serveSocket(services, websocket, headersOf(request.headers), match[1]),
    );
  });

  return {
    close(): void {
      websocketServer.close();
      for (const client of websocketServer.clients) {
        try {
          client.close();
        } catch (error) {
          appLogger.warn("Failed to close WebSocket client", { error });
        }
      }
    },
  };
}
