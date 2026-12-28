import type { PublicUserAppearance } from "#cosmetics/types.ts";

export const realtimeTopics = {
  acl: "space:acl",
  categories: "space:categories",
  categoryDocuments: "space:category-documents",
  documentTree: "space:document-tree",
  documents: "space:documents",
  extensions: "space:extensions",
  properties: "space:properties",
  document: (documentId: string) => `document:${documentId}`,
  documentComments: (documentId: string) => `document-comments:${documentId}`,
  workflowRuns: "space:workflow-runs",
  workflowRun: (runId: string) => `workflow-run:${runId}`,
  series: (name: string) => `series:${name}`,
  spaceEvents: "space:events",
  chat: "space:chat",
} as const;

export interface RealtimeSocket {
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** The only text messages, so that a host can answer them without waking the server. */
export const WS_PING = "ping";
export const WS_PONG = "pong";

export const WS_CLOSE_UNAUTHORIZED = 4401;
export const WS_CLOSE_FORBIDDEN = 4403;

export type RealtimeTopic = string;
type RealtimeEventData = Record<string, unknown> | null;

export interface RealtimeTopicEvent {
  topic: RealtimeTopic;
  data?: RealtimeEventData;
}

export type RealtimeEventInput = RealtimeTopic | RealtimeTopicEvent;

export interface SyncCursor {
  epoch: string;
  seq: number;
}

export interface RealtimeSubscribePayload {
  topics: RealtimeTopic[];
  cursor?: SyncCursor;
}

export interface RealtimeEventMessage {
  type: "event";
  topics: RealtimeTopic[];
  events: RealtimeTopicEvent[];
  timestamp: string;
  resync?: true;
  seq?: number;
  epoch?: string;
}

export interface RealtimeAccessChangedMessage {
  type: "access-changed";
  scope: "space" | "document";
  access: "refresh" | "edit" | "view" | "none";
  resourceId?: string;
}

export interface PresenceUser {
  id: string;
  name: string;
  image?: string | null;
  color?: string | null;
  appearance?: PublicUserAppearance;
}

export interface PresenceJoinPayload<TState = unknown> {
  room: string;
  clientId: string;
  user: PresenceUser;
  state?: TState;
}

export interface PresenceUpdatePayload<TState = unknown> {
  room: string;
  clientId: string;
  state: TState;
}

export interface PresenceLeavePayload {
  room: string;
  clientId: string;
}

export interface PresenceEnvelope<TState = unknown> {
  room: string;
  clientId: string;
  user: PresenceUser;
  state: TState | null;
  updatedAt: string;
}

export interface PresenceSnapshotMessage<TState = unknown> {
  type: "presence-snapshot";
  room: string;
  presences: PresenceEnvelope<TState>[];
}

export interface PresenceUpdateMessage<TState = unknown> {
  type: "presence-update";
  presence: PresenceEnvelope<TState>;
}

export interface PresenceLeaveMessage {
  type: "presence-leave";
  room: string;
  clientId: string;
  timestamp: string;
}

export type PresenceMessage<TState = unknown> =
  | PresenceSnapshotMessage<TState>
  | PresenceUpdateMessage<TState>
  | PresenceLeaveMessage;

const EXTENSION_PRESENCE_ROOM_PREFIX = "extension:";

export function extensionPresenceRoom(extensionId: string, room: string): string {
  if (!/^[a-zA-Z0-9._-]{1,96}$/.test(extensionId)) {
    throw new Error("Invalid extension id for presence room");
  }
  if (!/^[a-zA-Z0-9._-]{1,96}$/.test(room)) {
    throw new Error(
      "Presence room names may contain only letters, numbers, '.', '_' and '-'",
    );
  }
  return `${EXTENSION_PRESENCE_ROOM_PREFIX}${extensionId}:${room}`;
}

export function extensionIdFromPresenceRoom(room: string): string | null {
  if (!room.startsWith(EXTENSION_PRESENCE_ROOM_PREFIX)) return null;
  const match = /^extension:([a-zA-Z0-9._-]{1,96}):[a-zA-Z0-9._-]{1,96}$/.exec(room);
  return match?.[1] ?? "";
}

export function isDocumentRealtimeTopic(topic: string): topic is `document:${string}` {
  return topic.startsWith("document:") && topic.length > "document:".length;
}

export function isDocumentCommentsRealtimeTopic(
  topic: string,
): topic is `document-comments:${string}` {
  return (
    topic.startsWith("document-comments:") && topic.length > "document-comments:".length
  );
}

export function isSeriesRealtimeTopic(topic: string): topic is `series:${string}` {
  return topic.startsWith("series:") && topic.length > "series:".length;
}

export function isWorkflowRunRealtimeTopic(
  topic: string,
): topic is `workflow-run:${string}` {
  return topic.startsWith("workflow-run:") && topic.length > "workflow-run:".length;
}

export function toRealtimeTopicEvent(input: RealtimeEventInput): RealtimeTopicEvent {
  return typeof input === "string" ? { topic: input } : input;
}

export const WsMsgType = {
  Subscribe: 0,
  Unsubscribe: 1,
  Event: 2,
  Error: 3,
  YjsJoin: 4,
  YjsUpdate: 5,
  PresenceJoin: 6,
  PresenceUpdate: 7,
  PresenceLeave: 8,
  PresenceSnapshot: 9,
  AccessChanged: 12,
  YjsSyncRequest: 13,
  YjsJoined: 14,
  YjsReset: 15,
  CanvasJoin: 16,
  CanvasLeave: 17,
  CanvasJoined: 18,
  CanvasOps: 19,
  CanvasFlushed: 20,
  CanvasReload: 21,
  YjsPersisted: 22,
} as const;

export type WsMsgType = (typeof WsMsgType)[keyof typeof WsMsgType];

export interface YjsJoinPayload {
  documentId: string;
  generation?: string;
  stateVector?: string;
}

export interface YjsRoomGenerationPayload {
  documentId: string;
  generation: string;
}

/** The room's state vector as last written to storage, base64 encoded. */
export interface YjsPersistedPayload extends YjsRoomGenerationPayload {
  persisted: string;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

export interface RealtimeErrorPayload {
  message?: string;
  scope?:
    | "yjs-join"
    | "yjs-room"
    | "canvas-join"
    | "canvas-ops"
    | "presence-join"
    | "frame";
  documentId?: string;
  room?: string;
  frame?: string;
}

const wsMsgTypeNames = new Map<number, string>(
  Object.entries(WsMsgType).map(([name, value]) => [value, name]),
);

export function wsMsgTypeName(type: number | null | undefined): string {
  if (type === null || type === undefined) return "undecoded";
  return wsMsgTypeNames.get(type) ?? `unknown(${type})`;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function wsEncode(type: WsMsgType, payload: object): Uint8Array<ArrayBuffer> {
  const json = enc.encode(JSON.stringify(payload));
  const frame = new Uint8Array(1 + json.length);
  frame[0] = type;
  frame.set(json, 1);
  return frame;
}

export function wsEncodeYjsUpdate(
  documentId: string,
  update: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return wsEncodeYjsBinary(WsMsgType.YjsUpdate, documentId, update);
}

export function wsEncodeYjsSyncRequest(
  documentId: string,
  stateVector: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return wsEncodeYjsBinary(WsMsgType.YjsSyncRequest, documentId, stateVector);
}

export function wsEncodeDocumentFrame(
  type: WsMsgType,
  documentId: string,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return wsEncodeYjsBinary(type, documentId, payload);
}

export function wsDecodeDocumentFrame(payload: Uint8Array): {
  documentId: string;
  payload: Uint8Array;
} {
  const { documentId, update } = wsDecodeYjsUpdate(payload);
  return { documentId, payload: update };
}

export interface CanvasJoinedPayload {
  epoch: string;
  seq: number;
  bounds: [number, number, number, number];
}

export interface CanvasFlushedPayload {
  seq: number;
  bounds: [number, number, number, number];
}

export interface CanvasReloadPayload {
  epoch: string;
  seq: number;
}

interface CanvasOpsPayload {
  epoch?: string;
  opId: string;
  source?: "user" | "ai";
  records: Uint8Array[];
}

function writeVarint(out: number[], value: number): void {
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  out.push(rest);
}

function readVarint(bytes: Uint8Array, at: { offset: number }): number {
  let value = 0;
  let scale = 1;
  while (true) {
    if (at.offset >= bytes.length) throw new Error("Truncated canvas ops frame");
    const byte = bytes[at.offset++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return value;
    scale *= 0x80;
  }
}

export function encodeCanvasOps(ops: CanvasOpsPayload): Uint8Array {
  const head: number[] = [];
  for (const text of ops.epoch === undefined ? [ops.opId] : [ops.epoch, ops.opId]) {
    const bytes = enc.encode(text);
    writeVarint(head, bytes.length);
    head.push(...bytes);
  }
  head.push(ops.source === "ai" ? 1 : 0);
  const length = ops.records.reduce((sum, record) => sum + record.length, head.length);
  const payload = new Uint8Array(length);
  payload.set(head);
  let offset = head.length;
  for (const record of ops.records) {
    payload.set(record, offset);
    offset += record.length;
  }
  return payload;
}

export function decodeCanvasOps(
  payload: Uint8Array,
  withEpoch: boolean,
): CanvasOpsPayload {
  const at = { offset: 0 };
  const text = () => {
    const length = readVarint(payload, at);
    const value = dec.decode(payload.subarray(at.offset, at.offset + length));
    at.offset += length;
    return value;
  };
  const epoch = withEpoch ? text() : undefined;
  const opId = text();
  if (at.offset >= payload.length) throw new Error("Truncated canvas ops frame");
  const source = payload[at.offset++] === 1 ? "ai" : "user";
  const records: Uint8Array[] = [];
  while (at.offset < payload.length) {
    const start = at.offset;
    at.offset++;
    const length = readVarint(payload, at);
    at.offset += length;
    if (at.offset > payload.length) throw new Error("Truncated canvas ops frame");
    records.push(payload.slice(start, at.offset));
  }
  return { epoch, opId, source, records };
}

function wsEncodeYjsBinary(
  type: WsMsgType,
  documentId: string,
  body: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const idBytes = enc.encode(documentId);
  const frame = new Uint8Array(1 + 4 + idBytes.length + body.length);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, idBytes.length, false);
  frame.set(idBytes, 5);
  frame.set(body, 5 + idBytes.length);
  return frame;
}

export function wsDecode(data: Uint8Array): { type: WsMsgType; payload: Uint8Array } {
  return { type: data[0] as WsMsgType, payload: data.subarray(1) };
}

export function wsDecodeJson<T>(payload: Uint8Array): T {
  return JSON.parse(dec.decode(payload)) as T;
}

export function wsDecodeYjsUpdate(payload: Uint8Array): {
  documentId: string;
  update: Uint8Array;
} {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const idLength = view.getUint32(0, false);
  return {
    documentId: dec.decode(payload.subarray(4, 4 + idLength)),
    update: payload.subarray(4 + idLength),
  };
}
