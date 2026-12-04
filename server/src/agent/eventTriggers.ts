/**
 * Realtime topic triggers: a bot watches something in the space — a property
 * change, a document, a workflow run, a series. Matching events are coalesced
 * and queued behind a running round, then posted together into its channel as
 * rows that one round answers (or, when quiet, a later one).
 */

import { openSpaceStore } from "#db/client/store.ts";
import {
  type EventTrigger,
  listEventTriggers,
} from "#db/space/agentSchedules.ts";
import { getChatSession } from "#db/space/chatSessions.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import {
  type RealtimeEventEnvelope,
  subscribeToSyncEvents,
} from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { postChatEvents, waitForChatIdle } from "./chatTurns.ts";

/** Triggers of each space, loaded on its first event and dropped when one changes. */
const triggersBySpace = new Map<string, EventTrigger[]>();
let unsubscribe: (() => void) | null = null;

/** Drop a space's cached triggers after one was created or deleted. */
export function invalidateEventTriggers(spaceId: string): void {
  triggersBySpace.delete(spaceId);
}

export function startEventTriggers(platform: Platform): void {
  if (unsubscribe) return;
  unsubscribe = subscribeToSyncEvents((envelope) => {
    void dispatch(platform, envelope).catch((error) =>
      appLogger.error("Event trigger dispatch failed", {
        spaceId: envelope.spaceId,
        error,
      }),
    );
  });
}

export function stopEventTriggers(): void {
  unsubscribe?.();
  unsubscribe = null;
  triggersBySpace.clear();
  for (const batch of pendingBatches.values()) clearTimeout(batch.timer);
  pendingBatches.clear();
}

/**
 * Whether `pattern` describes `value`: object fields match recursively, and an
 * object pattern matches an array when any element does, so one predicate can
 * reach into `changes` without naming an index.
 */
function matchesTriggerPattern(value: unknown, pattern: unknown): boolean {
  if (Array.isArray(pattern)) {
    return (
      Array.isArray(value) && JSON.stringify(value) === JSON.stringify(pattern)
    );
  }
  if (pattern !== null && typeof pattern === "object") {
    if (Array.isArray(value)) {
      return value.some((item) => matchesTriggerPattern(item, pattern));
    }
    if (value === null || typeof value !== "object") return false;
    return Object.entries(pattern as Record<string, unknown>).every(([key, expected]) =>
      matchesTriggerPattern((value as Record<string, unknown>)[key], expected),
    );
  }
  return Object.is(value, pattern);
}

async function triggersOf(platform: Platform, spaceId: string): Promise<EventTrigger[]> {
  const cached = triggersBySpace.get(spaceId);
  if (cached) return cached;
  const triggers = await listEventTriggers(await openSpaceStore(platform, spaceId));
  triggersBySpace.set(spaceId, triggers);
  return triggers;
}

/** A bot posting into its own channel would otherwise watch itself forever. */
function isOwnChatEvent(
  trigger: EventTrigger,
  data: Record<string, unknown> | null,
): boolean {
  return data?.sessionId === trigger.sessionId;
}

/** How long events collect before they are posted, so a burst is one turn. */
const BATCH_DELAY_MS = 500;
/** Newest events kept per trigger while a long turn runs; older ones are dropped. */
const MAX_BATCH_EVENTS = 50;

type MatchedEvent = { topic: string; data: Record<string, unknown> | null };

interface PendingBatch {
  sessionId: string;
  /** Matched events by trigger, merged until this batch is posted. */
  triggers: Map<string, { trigger: EventTrigger; events: MatchedEvent[] }>;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Matched events waiting per session. A batch is posted only when the session
 * has no running round, and events that arrive until then join it: a running
 * turn is never disturbed, and a burst is answered by a single round.
 */
const pendingBatches = new Map<string, PendingBatch>();

const batchKey = (spaceId: string, sessionId: string) =>
  `${spaceId}\u0000${sessionId}`;

function enqueue(
  platform: Platform,
  spaceId: string,
  trigger: EventTrigger,
  events: MatchedEvent[],
): void {
  const key = batchKey(spaceId, trigger.sessionId);
  let batch = pendingBatches.get(key);
  if (!batch) {
    batch = {
      sessionId: trigger.sessionId,
      triggers: new Map(),
      timer: setTimeout(() => {
        void flush(platform, spaceId, key).catch((error) =>
          appLogger.error("An event trigger batch failed", {
            spaceId,
            sessionId: trigger.sessionId,
            error,
          }),
        );
      }, BATCH_DELAY_MS),
    };
    batch.timer.unref?.();
    pendingBatches.set(key, batch);
  }

  const entry = batch.triggers.get(trigger.id) ?? { trigger, events: [] };
  entry.events.push(...events);
  if (entry.events.length > MAX_BATCH_EVENTS) {
    entry.events.splice(0, entry.events.length - MAX_BATCH_EVENTS);
  }
  batch.triggers.set(trigger.id, entry);
}

async function flush(
  platform: Platform,
  spaceId: string,
  key: string,
): Promise<void> {
  const batch = pendingBatches.get(key);
  if (!batch) return;
  // Events merging in meanwhile join this batch; only a finished round lets it post.
  await waitForChatIdle(spaceId, batch.sessionId);
  if (pendingBatches.get(key) !== batch) return;
  pendingBatches.delete(key);

  const session = await getChatSession(
    await openSpaceStore(platform, spaceId),
    batch.sessionId,
  );
  if (!session || session.visibility !== "space" || session.archived) {
    appLogger.warn("An event trigger batch has no bot session to post into", {
      spaceId,
      sessionId: batch.sessionId,
    });
    return;
  }

  await postChatEvents(
    platform,
    session,
    [...batch.triggers.values()].map(({ trigger, events }) => ({
      source: "trigger",
      text: trigger.prompt,
      data: { triggerId: trigger.id, events },
      quiet: trigger.quiet,
      sentBy: trigger.createdBy,
    })),
    null,
  );
}

async function dispatch(
  platform: Platform,
  envelope: RealtimeEventEnvelope,
): Promise<void> {
  const triggers = await triggersOf(platform, envelope.spaceId);
  if (triggers.length === 0) return;

  const fired = new Map<string, { trigger: EventTrigger; events: MatchedEvent[] }>();
  for (const event of envelope.events) {
    for (const trigger of triggers) {
      if (trigger.topic !== event.topic) continue;
      if (
        trigger.topic === realtimeTopics.chat &&
        isOwnChatEvent(trigger, event.data ?? null)
      ) {
        continue;
      }
      if (
        trigger.match !== null &&
        !matchesTriggerPattern(event.data, trigger.match)
      ) {
        continue;
      }
      const entry = fired.get(trigger.id) ?? { trigger, events: [] };
      entry.events.push({ topic: event.topic, data: event.data ?? null });
      fired.set(trigger.id, entry);
    }
  }

  for (const { trigger, events } of fired.values()) {
    enqueue(platform, envelope.spaceId, trigger, events);
  }
}
