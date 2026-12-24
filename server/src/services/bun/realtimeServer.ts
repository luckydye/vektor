import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import { appLogger } from "#observability/logger.ts";
import { serveRealtimeSocket } from "#realtime/websocket.ts";
import { isNodeUpgradePath } from "#services/bun/nodeServer.ts";
import type { Services } from "#services/services.ts";

interface RealtimeWebSocketServer {
  close(): void;
}

function toBuffer(rawMessage: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(rawMessage)) return Buffer.concat(rawMessage);
  return Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage);
}

export function attachRealtimeWebSocketServer(
  services: Pick<Services, "authDb" | "docSerializer" | "identity">,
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

    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      const session = serveRealtimeSocket(
        services,
        websocket,
        request.headers as unknown as Headers,
        match[1],
      );
      websocket.on("message", (rawMessage: Buffer | ArrayBuffer | Buffer[]) =>
        session.message(toBuffer(rawMessage)),
      );
      websocket.once("close", session.end);
    });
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
