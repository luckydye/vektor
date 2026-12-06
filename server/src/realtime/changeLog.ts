import { randomUUID } from "node:crypto";
import type { RealtimeTopic, RealtimeTopicEvent, SyncCursor } from "./protocol.ts";

export const SYNC_HISTORY_LIMIT = 256;

const SYNC_HISTORY_SPACES = 512;

interface SpaceHistory {
  epoch: string;
  entries: Array<{ seq: number; events: RealtimeTopicEvent[] }>;
  nextSeq: number;
}

const histories = new Map<string, SpaceHistory>();

export type SyncCatchUp =
  | { kind: "resync" }
  | { kind: "events"; cursor: SyncCursor; events: RealtimeTopicEvent[] };

function historyFor(spaceId: string): SpaceHistory {
  const existing = histories.get(spaceId);
  if (existing) histories.delete(spaceId);
  const history = existing ?? { epoch: randomUUID(), entries: [], nextSeq: 1 };
  histories.set(spaceId, history);

  while (histories.size > SYNC_HISTORY_SPACES) {
    const oldest = histories.keys().next();
    if (oldest.done || oldest.value === spaceId) break;
    histories.delete(oldest.value);
  }

  return history;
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
  const history = histories.get(spaceId);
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
