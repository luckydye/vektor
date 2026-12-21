import { appendSyncEnvelope } from "./changeLog.ts";
import { documentLockChangedKind } from "./changes.ts";
import {
  type RealtimeEventInput,
  type RealtimeTopic,
  type RealtimeTopicEvent,
  realtimeTopics,
  toRealtimeTopicEvent,
} from "./protocol.ts";
import { findSpaceSync, spaceSync } from "./spaceSync.ts";

export interface RealtimeEventEnvelope {
  spaceId: string;
  topics: RealtimeTopic[];
  events: RealtimeTopicEvent[];
  timestamp: string;
  seq: number;
  epoch: string;
}

const listeners = new Set<(event: RealtimeEventEnvelope) => void>();
let authorizationChangeHandler: ((event: { spaceId: string }) => void) | undefined;
const DEBOUNCE_DELAY = 100;

export function setAuthorizationChangeHandler(
  handler: (event: { spaceId: string }) => void,
): void {
  authorizationChangeHandler = handler;
}

function flushSyncEvents(spaceId: string) {
  const state = findSpaceSync(spaceId);
  if (!state) return;
  state.debounceTimer = null;
  const topicEvents = state.pendingEvents;
  if (!topicEvents) return;
  state.pendingEvents = null;

  const events = [...topicEvents.values()];
  const envelope: RealtimeEventEnvelope = {
    spaceId,
    topics: [...topicEvents.keys()],
    events,
    timestamp: new Date().toISOString(),
    ...appendSyncEnvelope(spaceId, events),
  };
  for (const listener of listeners) {
    listener(envelope);
  }
}

export function subscribeToSyncEvents(
  listener: (event: RealtimeEventEnvelope) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function sendSyncEvent(spaceId: string, ...events: RealtimeEventInput[]) {
  if (events.length === 0) {
    return;
  }

  const state = spaceSync(spaceId);
  const pendingTopicEvents =
    state.pendingEvents ?? new Map<RealtimeTopic, RealtimeTopicEvent>();
  let authorizationChanged = false;
  for (const event of events) {
    const normalizedEvent = toRealtimeTopicEvent(event);
    authorizationChanged ||=
      normalizedEvent.topic === realtimeTopics.acl ||
      normalizedEvent.data?.kind === documentLockChangedKind;
    pendingTopicEvents.set(normalizedEvent.topic, normalizedEvent);
  }
  if (authorizationChanged) authorizationChangeHandler?.({ spaceId });
  state.pendingEvents = pendingTopicEvents;

  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => flushSyncEvents(spaceId), DEBOUNCE_DELAY);
}
