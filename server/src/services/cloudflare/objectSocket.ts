import type { WebSocket as WorkersWebSocket } from "@cloudflare/workers-types";
import type { RealtimeSocket } from "#realtime/protocol.ts";

const OPEN = 1;
const CLOSED = 3;

/** A socket that counts as closed once its object has been replaced or either side closed it. */
export class ObjectSocket implements RealtimeSocket {
  ended = false;

  constructor(
    readonly socket: WorkersWebSocket,
    readonly objectRuns: () => boolean,
    readonly onEnd: () => void,
  ) {}

  get readyState(): number {
    return this.ended || !this.objectRuns() ? CLOSED : this.socket.readyState;
  }

  send(data: Uint8Array): void {
    if (this.readyState === OPEN) this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === OPEN) this.socket.close(code, reason);
    this.end();
  }

  /** Does not wait for the peer, which never answers a close if it has vanished. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.onEnd();
  }
}
