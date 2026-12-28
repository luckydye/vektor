import type { RunnerRequest } from "#runners/contract.ts";

export const NODE_PING_INTERVAL_MS = 15_000;
export const NODE_OFFLINE_AFTER_MS = 45_000;

export type NodeHelloFrame = {
  type: "hello";
  name: string;
  os: string;
  workdir: string;
  adapters: string[];
  maxSessions: number;
  shared: boolean;
};

export type ServerToNodeFrame =
  | { type: "run"; request: RunnerRequest }
  | { type: "cancel"; runId: string }
  /** First on each connection: the agent sessions to keep, as the server may have forgotten others. */
  | { type: "sessions"; open: string[] }
  | { type: "screen.open"; sessionId: string; screenId: string }
  | { type: "screen.input"; screenId: string; events: ScreenInputEvent[] }
  | { type: "screen.close"; screenId: string }
  | { type: "ping" };

export type NodeToServerFrame =
  | NodeHelloFrame
  | { type: "screen"; sessionId: string }
  | { type: "screen.end"; screenId: string; error?: string }
  | { type: "ping" };

export type ScreenInputEvent =
  | { move: { x: number; y: number } }
  | { button: { button: number; down: boolean } }
  | { key: { code: number; down: boolean } }
  | { scroll: { value: number; horizontal: boolean } };

export function isScreenInputEvent(value: unknown): value is ScreenInputEvent {
  if (typeof value !== "object" || value === null) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1) return false;
  const [kind, body] = entries[0] as [string, Record<string, unknown>];
  if (typeof body !== "object" || body === null) return false;
  const int = (v: unknown) => Number.isInteger(v);
  const bool = (v: unknown) => typeof v === "boolean";
  if (kind === "move") return int(body.x) && int(body.y);
  if (kind === "button") return int(body.button) && bool(body.down);
  if (kind === "key") return int(body.code) && bool(body.down);
  if (kind === "scroll") return int(body.value) && bool(body.horizontal);
  return false;
}

export function encodeScreenMedia(
  screenId: string,
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const id = new TextEncoder().encode(screenId);
  const message = new Uint8Array(1 + id.length + bytes.length);
  message[0] = id.length;
  message.set(id, 1);
  message.set(bytes, 1 + id.length);
  return message;
}

export function decodeScreenMedia(message: Uint8Array) {
  const end = 1 + message[0];
  return {
    screenId: new TextDecoder().decode(message.subarray(1, end)),
    bytes: message.subarray(end),
  };
}

export function parseFrame<T extends { type: string }>(raw: string): T | null {
  try {
    const frame = JSON.parse(raw) as unknown;
    if (
      typeof frame === "object" &&
      frame !== null &&
      typeof (frame as { type?: unknown }).type === "string"
    ) {
      return frame as T;
    }
  } catch {}
  return null;
}

export type NodeSummary = {
  name: string;
  os: string;
  workdir: string;
  adapters: string[];
  maxSessions: number;
  shared: boolean;
};
