import type { CanvasDocumentHandle } from "@vektorapp/canvas/server";
import type { RealtimeTopic, RealtimeTopicEvent } from "./protocol.ts";
import type { RoomStore } from "./roomStore.ts";

export type CanvasFlushListener = (payload: {
  seq: number;
  bounds: [number, number, number, number];
}) => void;

export interface SpaceSyncHistory {
  epoch: string;
  entries: Array<{ seq: number; events: RealtimeTopicEvent[] }>;
  nextSeq: number;
}

/**
 * Per-space live sync & collaborative editing state.
 * Grouping all ephemeral room, working-set, catch-up, and debounce state by
 * `spaceId` isolates spaces cleanly and aligns with per-space Durable Objects.
 */
export interface SpaceSync {
  readonly spaceId: string;
  readonly canvasWorkingSets: Map<string, Promise<CanvasDocumentHandle>>;
  readonly canvasFlushListeners: Map<string, Set<CanvasFlushListener>>;
  readonly canvasRooms: Map<string, unknown>;
  readonly yRooms: Map<string, unknown>;
  /** Null where the rooms live as long as their clients. */
  roomStore: RoomStore | null;
  history: SpaceSyncHistory | null;
  pendingEvents: Map<RealtimeTopic, RealtimeTopicEvent> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

const spaces = new Map<string, SpaceSync>();

export function spaceSync(spaceId: string): SpaceSync {
  let state = spaces.get(spaceId);
  if (!state) {
    state = {
      spaceId,
      canvasWorkingSets: new Map(),
      canvasFlushListeners: new Map(),
      canvasRooms: new Map(),
      yRooms: new Map(),
      roomStore: null,
      history: null,
      pendingEvents: null,
      debounceTimer: null,
    };
    spaces.set(spaceId, state);
  }
  return state;
}

export function findSpaceSync(spaceId: string): SpaceSync | undefined {
  return spaces.get(spaceId);
}

export function allSpaceSyncs(): IterableIterator<SpaceSync> {
  return spaces.values();
}

export function evictSpaceSync(spaceId: string): void {
  const state = spaces.get(spaceId);
  if (!state) return;
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = null;
  state.pendingEvents = null;
  state.history = null;
  state.canvasWorkingSets.clear();
  state.canvasFlushListeners.clear();
  state.canvasRooms.clear();
  state.yRooms.clear();
  spaces.delete(spaceId);
}
