import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import { appLogger } from "#observability/logger.ts";
import {
  decrementWebSocketConnections,
  incrementWebSocketConnections,
} from "#observability/metrics.ts";
import {
  acceptRealtimeConnection,
  type RealtimeConnection,
} from "#realtime/websocket.ts";
import { isNodeUpgradePath } from "#services/bun/nodeServer.ts";
import type { Services } from "#services/services.ts";

interface RealtimeWebSocketServer {
  close(): void;
}

const CONNECTION_IDLE_TIMEOUT_MS = 90_000;
const IDLE_SWEEP_INTERVAL_MS = 30_000;

function toBuffer(rawMessage: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(rawMessage)) return Buffer.concat(rawMessage);
  return Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage);
}

export function attachRealtimeWebSocketServer(
  services: Pick<Services, "authDb" | "docSerializer" | "identity">,
  server: Server,
): RealtimeWebSocketServer {
  const websocketServer = new WebSocketServer({ noServer: true });
  const lastSeenAt = new WeakMap<object, number>();

  const idleSweep = setInterval(() => {
    const deadline = Date.now() - CONNECTION_IDLE_TIMEOUT_MS;
    for (const client of websocketServer.clients) {
      if ((lastSeenAt.get(client) ?? 0) > deadline) continue;
      client.terminate();
    }
  }, IDLE_SWEEP_INTERVAL_MS);
  idleSweep.unref?.();

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const match = url.pathname.match(/^\/events\/([^/]+)$/);
    if (!match) {
      if (!isNodeUpgradePath(url.pathname)) socket.destroy();
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      incrementWebSocketConnections();
      websocket.once("close", decrementWebSocketConnections);
      lastSeenAt.set(websocket, Date.now());
      let connection: RealtimeConnection | null = null;
      let closed = false;
      websocket.on("close", () => {
        closed = true;
        connection?.close();
      });
      const accepting = acceptRealtimeConnection(
        services,
        websocket,
        request.headers as unknown as Headers,
        match[1],
      )
        .then((accepted) => {
          if (closed) {
            accepted?.close();
            return null;
          }
          connection = accepted;
          return accepted;
        })
        .catch((error: unknown) => {
          appLogger.warn("Could not accept a realtime connection", {
            error,
            spaceId: match[1],
          });
          websocket.close();
          return null;
        });
      // Clients send as soon as the socket opens, so frames wait for authentication instead of being lost.
      websocket.on("message", (rawMessage: Buffer | ArrayBuffer | Buffer[]) => {
        lastSeenAt.set(websocket, Date.now());
        void accepting.then((accepted) => accepted?.message(toBuffer(rawMessage)));
      });
    });
  });

  return {
    close(): void {
      clearInterval(idleSweep);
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
