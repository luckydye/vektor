import { randomUUID } from "node:crypto";
import type { RealtimeTopic, RealtimeTopicEvent, SyncCursor } from "./protocol.ts";
import { findSpaceSync, type SpaceSyncHistory, spaceSync } from "./spaceSync.ts";

export const SYNC_HISTORY_LIMIT = 256;

const SYNC_HISTORY_SPACES = 512;

const historyOrder = new Set<string>();

export type SyncCatchUp =
  | { kind: "resync" }
  | { kind: "events"; cursor: SyncCursor; events: RealtimeTopicEvent[] };

function historyFor(spaceId: string): SpaceSyncHistory {
  const state = spaceSync(spaceId);
  state.history ??= { epoch: randomUUID(), entries: [], nextSeq: 1 };
  historyOrder.delete(spaceId);
  historyOrder.add(spaceId);

  while (historyOrder.size > SYNC_HISTORY_SPACES) {
    const oldest = historyOrder.values().next();
    if (oldest.done || oldest.value === spaceId) break;
    historyOrder.delete(oldest.value);
    const evicted = findSpaceSync(oldest.value);
    if (evicted) evicted.history = null;
  }

  return state.history;
}

export function appendSyncEnvelope(
  spaceId: string,
  events: RealtimeTopicEvent[],
): SyncCursor {
  const history = historyFor(spaceId);
  const seq = history.nextSeq++;
  history.entries.push({ seq, events });
  if (history.entries.length > SYNC_HISTORY_LIMIT) {
    history.entries.splice(0, history.entries.length - SYNC_HISTORY_LIMIT);
  }
  return { epoch: history.epoch, seq };
}

export function headSyncCursor(spaceId: string): SyncCursor {
  const history = historyFor(spaceId);
  return { epoch: history.epoch, seq: history.nextSeq - 1 };
}

export function catchUpSince(
  spaceId: string,
  cursor: SyncCursor,
  isSubscribed: (topic: RealtimeTopic) => boolean,
): SyncCatchUp {
  const history = findSpaceSync(spaceId)?.history;
  if (!history || cursor.epoch !== history.epoch) return { kind: "resync" };

  const oldest = history.entries[0];
  const head = { epoch: history.epoch, seq: history.nextSeq - 1 };
  if (!oldest) return { kind: "events", cursor: head, events: [] };
  if (oldest.seq > cursor.seq + 1) return { kind: "resync" };

  const missed = new Map<RealtimeTopic, RealtimeTopicEvent>();
  for (const entry of history.entries) {
    if (entry.seq <= cursor.seq) continue;
    for (const event of entry.events) {
      if (!isSubscribed(event.topic)) continue;
      missed.set(event.topic, event);
    }
  }

  return { kind: "events", cursor: head, events: [...missed.values()] };
}
