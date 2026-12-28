import type {
  DurableObjectState,
  WebSocket as WorkersWebSocket,
} from "@cloudflare/workers-types";
import { appLogger } from "#observability/logger.ts";
import { WS_CLOSE_FORBIDDEN, WS_PING, WS_PONG } from "#realtime/protocol.ts";
import {
  authenticateConnection,
  IDLE_TIMEOUT_MS,
  openRealtimeConnection,
  type RealtimeConnection,
  type RealtimeConnectionState,
} from "#realtime/websocket.ts";
import type { Services } from "#services/services.ts";
import { ObjectSocket } from "./objectSocket.ts";

/** What fits next to a socket, which outlives the object's memory. */
const MAX_STATE_BYTES = 15_000;
const TICK_INTERVAL_MS = 30_000;
const WS_CLOSE_RESTART = 1012;
const OPEN = 1;

interface Attachment {
  userId: string | null;
  openedAt: number;
  /** The connection's state as JSON; missing when it does not fit. */
  state?: Uint8Array;
}

interface Session {
  socket: ObjectSocket;
  connection: RealtimeConnection;
  attachment: Attachment;
  saved: string;
}

/** How to silence what an earlier start of a space's object left listening in this isolate. */
const earlierStarts = new Map<string, () => void>();

/** The realtime connections of one space, which go on after the object slept. */
export class ObjectConnections {
  readonly sessions = new Map<WorkersWebSocket, Session>();
  lastTickAt = 0;

  constructor(
    readonly ctx: DurableObjectState,
    readonly services: Pick<Services, "authDb" | "docSerializer" | "identity">,
    readonly spaceId: string,
    readonly onLastClosed: () => void,
  ) {
    earlierStarts.get(spaceId)?.();
    earlierStarts.delete(spaceId);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(WS_PING, WS_PONG));
  }

  open(websocket: WorkersWebSocket, attachment: Attachment): Session {
    const socket = new ObjectSocket(websocket, () => this.end(websocket));
    const { userId } = attachment;
    const { services, spaceId } = this;
    const connection = openRealtimeConnection(services, socket, userId, spaceId, () =>
      this.save(session),
    );
    const session: Session = { socket, connection, attachment, saved: "" };
    this.sessions.set(websocket, session);
    earlierStarts.set(spaceId, () => this.detach());
    return session;
  }

  async accept(websocket: WorkersWebSocket, headers: Headers): Promise<void> {
    this.ctx.acceptWebSocket(websocket);
    const socket = new ObjectSocket(websocket, () => {});
    try {
      const { services, spaceId } = this;
      const user = await authenticateConnection(services, socket, headers, spaceId);
      if (user) this.save(this.open(websocket, { ...user, openedAt: Date.now() }));
    } catch (error) {
      appLogger.warn("Could not accept a realtime connection", { error });
      socket.close();
    }
  }

  /** Continues with the sockets that stayed open; returns whether there are any. */
  async resume(): Promise<boolean> {
    for (const websocket of this.ctx.getWebSockets()) {
      if (websocket.readyState !== OPEN) continue;
      const attachment = websocket.deserializeAttachment() as Attachment | null;
      if (!attachment?.state) {
        websocket.close(WS_CLOSE_RESTART, "Restart");
        continue;
      }
      const session = this.open(websocket, attachment);
      session.saved = new TextDecoder().decode(attachment.state);
      try {
        await session.connection.restore(
          JSON.parse(session.saved) as RealtimeConnectionState,
        );
      } catch (error) {
        appLogger.error("Could not resume a realtime connection", { error });
        session.socket.close(WS_CLOSE_RESTART, "Restart");
      }
    }
    // Access may have changed while the space slept, and nothing may be sent before that is known.
    await Promise.all(
      [...this.sessions.values()].map(({ connection }) => connection.revalidate()),
    );
    return this.sessions.size > 0;
  }

  save(session: Session): void {
    if (session.socket.ended) return;
    const saved = JSON.stringify(session.connection.state());
    if (saved === session.saved) return;
    session.saved = saved;
    const state = new TextEncoder().encode(saved);
    const { userId, openedAt } = session.attachment;
    session.attachment = {
      userId,
      openedAt,
      ...(state.length <= MAX_STATE_BYTES ? { state } : {}),
    };
    session.socket.socket.serializeAttachment(session.attachment);
  }

  async message(websocket: WorkersWebSocket, data: ArrayBuffer | string): Promise<void> {
    const session = this.sessions.get(websocket);
    if (!session || typeof data === "string") return;
    await session.connection.message(new Uint8Array(data));
    this.save(session);
  }

  end(websocket: WorkersWebSocket): void {
    const session = this.sessions.get(websocket);
    if (!session) return;
    this.sessions.delete(websocket);
    session.socket.ended = true;
    session.connection.close();
    if (this.sessions.size > 0) return;
    earlierStarts.delete(this.spaceId);
    this.onLastClosed();
  }

  closeAll(): void {
    for (const { socket } of [...this.sessions.values()]) {
      socket.close(WS_CLOSE_FORBIDDEN, "Forbidden");
    }
  }

  detach(): void {
    for (const { socket, connection } of this.sessions.values()) {
      socket.ended = true;
      connection.detach();
    }
  }

  /** Looks after the connections whenever something happens anyway; a timer would keep the object awake. */
  tick(now: number): boolean {
    if (now - this.lastTickAt < TICK_INTERVAL_MS) return false;
    this.lastTickAt = now;
    for (const [websocket, session] of this.sessions) {
      const pingedAt = this.ctx.getWebSocketAutoResponseTimestamp(websocket)?.getTime();
      const seenAt = Math.max(pingedAt ?? 0, session.attachment.openedAt);
      if (now - seenAt >= IDLE_TIMEOUT_MS) session.socket.close();
      else void session.connection.revalidate();
    }
    return true;
  }
}
