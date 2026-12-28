import type { WebSocket as WorkersWebSocket } from "@cloudflare/workers-types";
import type { RealtimeSocket } from "#realtime/protocol.ts";

const OPEN = 1;
const CLOSED = 3;

/** A socket that counts as closed as soon as this side closed it. */
export class ObjectSocket implements RealtimeSocket {
  ended = false;

  constructor(
    readonly socket: WorkersWebSocket,
    readonly onClose: () => void,
  ) {}

  get readyState(): number {
    return this.ended ? CLOSED : this.socket.readyState;
  }

  send(data: Uint8Array): void {
    if (this.readyState === OPEN) this.socket.send(data);
  }

  /** Does not wait for the peer, which never answers a close if it has vanished. */
  close(code?: number, reason?: string): void {
    if (this.readyState !== OPEN) return;
    this.socket.close(code, reason);
    this.onClose();
  }
}
