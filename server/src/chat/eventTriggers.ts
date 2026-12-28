import { canAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { postChatEvents, waitForChatIdle } from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import type { EventTrigger } from "#core/types.ts";
import { appLogger } from "#observability/logger.ts";
import { type RealtimeEventEnvelope, subscribeToSyncEvents } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import type { Services } from "#services/services.ts";

/** A trigger with its match pattern parsed once, since every sync event is tested against it. */
type LoadedTrigger = EventTrigger & { match: unknown };

const triggersBySpace = new Map<string, LoadedTrigger[]>();
let unsubscribe: (() => void) | null = null;

export function invalidateEventTriggers(spaceId: string): void {
  triggersBySpace.delete(spaceId);
}

/** Drops a space's triggers and what they wait to post, for when what ran them is gone. */
export function forgetEventTriggers(spaceId: string): void {
  invalidateEventTriggers(spaceId);
  for (const [key, batch] of pendingBatches) {
    if (!key.startsWith(batchKey(spaceId, ""))) continue;
    clearTimeout(batch.timer);
    pendingBatches.delete(key);
  }
}

export function startEventTriggers(services: Services): void {
  if (unsubscribe) return;
  unsubscribe = subscribeToSyncEvents((envelope) => {
    void dispatch(services, envelope).catch((error) =>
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

function matchesTriggerPattern(value: unknown, pattern: unknown): boolean {
  if (Array.isArray(pattern)) {
    return Array.isArray(value) && JSON.stringify(value) === JSON.stringify(pattern);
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

async function triggersOf(spaceId: string): Promise<LoadedTrigger[]> {
  const cached = triggersBySpace.get(spaceId);
  if (cached) return cached;
  const rows = await invoke(spaceId, "schedules.listEventTriggers");
  const triggers = rows.map((trigger) => ({
    ...trigger,
    match: trigger.eventMatch === null ? null : JSON.parse(trigger.eventMatch),
  }));
  triggersBySpace.set(spaceId, triggers);
  return triggers;
}

function isOwnChatEvent(
  trigger: EventTrigger,
  data: Record<string, unknown> | null,
): boolean {
  return data?.sessionId === trigger.sessionId;
}

const BATCH_DELAY_MS = 500;
const MAX_BATCH_EVENTS = 50;

type MatchedEvent = { topic: string; data: Record<string, unknown> | null };

interface PendingBatch {
  sessionId: string;
  triggers: Map<string, { trigger: EventTrigger; events: MatchedEvent[] }>;
  timer: ReturnType<typeof setTimeout>;
}

const pendingBatches = new Map<string, PendingBatch>();

const batchKey = (spaceId: string, sessionId: string) => `${spaceId}\u0000${sessionId}`;

function enqueue(
  services: Services,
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
        void flush(services, spaceId, key).catch((error) =>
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

async function flush(services: Services, spaceId: string, key: string): Promise<void> {
  const batch = pendingBatches.get(key);
  if (!batch) return;
  await waitForChatIdle(spaceId, batch.sessionId);
  if (pendingBatches.get(key) !== batch) return;
  pendingBatches.delete(key);

  const session = await invoke(spaceId, "chat.get", {
    sessionId: batch.sessionId,
  });
  if (!session || session.visibility !== "space" || session.archived) {
    appLogger.warn("An event trigger batch has no bot session to post into", {
      spaceId,
      sessionId: batch.sessionId,
    });
    return;
  }

  await postChatEvents(
    services,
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

function eventDocumentId(topic: string, data: unknown): string | null {
  if (topic.startsWith("document:")) return topic.slice("document:".length) || null;
  if (topic.startsWith("document-comments:")) {
    return topic.slice("document-comments:".length) || null;
  }
  if (data && typeof data === "object" && "documentId" in data) {
    const value = (data as { documentId?: unknown }).documentId;
    if (typeof value === "string" && value) return value;
  }
  return null;
}

async function triggerMaySeeEvent(
  services: Services,
  spaceId: string,
  trigger: EventTrigger,
  topic: string,
  data: unknown,
): Promise<boolean> {
  const documentId = eventDocumentId(topic, data);
  const target = documentId
    ? { type: ResourceType.DOCUMENT, id: documentId }
    : { type: ResourceType.SPACE, id: spaceId };
  const botPrincipal = `bot:${trigger.sessionId}`;
  const [creatorOk, botOk] = await Promise.all([
    canAccess(services, spaceId, target, trigger.createdBy, Permission.VIEWER),
    canAccess(services, spaceId, target, botPrincipal, Permission.VIEWER),
  ]);
  return creatorOk && botOk;
}

async function dispatch(
  services: Services,
  envelope: RealtimeEventEnvelope,
): Promise<void> {
  const triggers = await triggersOf(envelope.spaceId);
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
      if (trigger.match !== null && !matchesTriggerPattern(event.data, trigger.match)) {
        continue;
      }
      if (
        !(await triggerMaySeeEvent(
          services,
          envelope.spaceId,
          trigger,
          event.topic,
          event.data ?? null,
        ))
      ) {
        continue;
      }
      const entry = fired.get(trigger.id) ?? { trigger, events: [] };
      entry.events.push({ topic: event.topic, data: event.data ?? null });
      fired.set(trigger.id, entry);
    }
  }

  for (const { trigger, events } of fired.values()) {
    enqueue(services, envelope.spaceId, trigger, events);
  }
}
