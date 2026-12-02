import { and, count, desc, eq, isNotNull } from "drizzle-orm";
import { many } from "#db/client/query.ts";
import { type SpaceStore, wakeSpaceAfterCommit } from "#db/client/store.ts";
import { createId } from "#db/ids.ts";
import { type WorkflowSchedule, workflowSchedule } from "#db/schema/space.ts";
import { computeNextRunAt } from "./workflowSchedules.ts";

/**
 * Agent triggers are rows of the workflow schedule table that carry a prompt
 * instead of a workflow document: a due time (the cron scheduler claims and
 * fires those) or a realtime topic (the event trigger runner posts their event).
 */
export type AgentSchedule = WorkflowSchedule & { prompt: string };

/** An agent trigger that watches a realtime topic, with its stored pattern parsed. */
export type EventTrigger = AgentSchedule & { topic: string; match: unknown };

const isAgentSchedule = (schedule: WorkflowSchedule): schedule is AgentSchedule =>
  schedule.prompt !== null;

/** Most event triggers one channel or thread may have; each event fans out to all of them. */
const MAX_EVENT_TRIGGERS = 20;
const MAX_TOPIC_CHARS = 200;
const MAX_PROMPT_CHARS = 20_000;
const MAX_MATCH_CHARS = 2_000;

export class InvalidEventTriggerError extends Error {}

function checkedTopic(topic: string): string {
  const value = topic.trim();
  if (!value) throw new InvalidEventTriggerError("An event trigger needs a topic");
  if (value.length > MAX_TOPIC_CHARS) {
    throw new InvalidEventTriggerError(
      `The topic must be at most ${MAX_TOPIC_CHARS} characters`,
    );
  }
  if (/\s/.test(value)) {
    throw new InvalidEventTriggerError("The topic cannot contain whitespace");
  }
  return value;
}

function checkedPrompt(prompt: string): string {
  const value = prompt.trim();
  if (!value) throw new InvalidEventTriggerError("An event trigger needs a prompt");
  if (value.length > MAX_PROMPT_CHARS) {
    throw new InvalidEventTriggerError(
      `The prompt must be at most ${MAX_PROMPT_CHARS} characters`,
    );
  }
  return value;
}

function checkedMatch(match: unknown): string | null {
  if (match === undefined || match === null) return null;
  const stored = JSON.stringify(match);
  if (stored.length > MAX_MATCH_CHARS) {
    throw new InvalidEventTriggerError(
      `The match must be at most ${MAX_MATCH_CHARS} characters as JSON`,
    );
  }
  return stored;
}

/** A row's stored match pattern, parsed; null matches every event on its topic. */
export function eventMatchOf(trigger: Pick<WorkflowSchedule, "eventMatch">): unknown {
  return trigger.eventMatch === null ? null : JSON.parse(trigger.eventMatch);
}

export async function createAgentSchedule(
  s: SpaceStore,
  params: {
    prompt: string;
    /** The session to post into; unset opens a new one each time. */
    sessionId?: string;
    /** Due time of a one-shot schedule; a recurring one starts at its next occurrence. */
    runAt?: Date;
    cronExpression?: string;
    timezone?: string | null;
    createdBy: string;
  },
): Promise<AgentSchedule> {
  const now = new Date();
  const nextRunAt =
    params.runAt ??
    (params.cronExpression
      ? computeNextRunAt(params.cronExpression, params.timezone, now)
      : null);
  if (!nextRunAt) throw new Error("A schedule needs runAt or cronExpression");

  const [created] = await s.db
    .insert(workflowSchedule)
    .values({
      id: createId("workflowSchedule"),
      documentId: null,
      prompt: params.prompt,
      sessionId: params.sessionId ?? null,
      cronExpression: params.cronExpression ?? null,
      timezone: params.timezone ?? null,
      // Match SQLite's whole-second precision.
      nextRunAt: new Date(Math.floor(nextRunAt.getTime() / 1000) * 1000),
      createdAt: now,
      updatedAt: now,
      createdBy: params.createdBy,
    })
    .returning();
  if (!created || !isAgentSchedule(created)) {
    throw new Error("Failed to create agent schedule");
  }
  wakeSpaceAfterCommit(s);
  return created;
}

export async function listAgentTriggers(
  s: SpaceStore,
  createdBy: string,
): Promise<AgentSchedule[]> {
  const schedules = await many(
    s.db
      .select()
      .from(workflowSchedule)
      .where(
        and(
          isNotNull(workflowSchedule.prompt),
          eq(workflowSchedule.createdBy, createdBy),
        ),
      )
      .orderBy(desc(workflowSchedule.createdAt)),
  );
  return schedules.filter(isAgentSchedule);
}

/** Every event trigger in the space, for the process that dispatches its realtime events. */
export async function listEventTriggers(s: SpaceStore): Promise<EventTrigger[]> {
  const rows = await many(
    s.db.select().from(workflowSchedule).where(isNotNull(workflowSchedule.topic)),
  );
  return rows.map((row) => {
    if (row.topic === null) throw new Error("An event trigger lost its topic");
    return { ...row, topic: row.topic, match: eventMatchOf(row) };
  });
}

export async function createEventTrigger(
  s: SpaceStore,
  params: {
    sessionId: string;
    topic: string;
    prompt: string;
    match?: unknown;
    quiet: boolean;
    createdBy: string;
  },
): Promise<EventTrigger> {
  const [existing] = await many(
    s.db
      .select({ count: count() })
      .from(workflowSchedule)
      .where(
        and(
          eq(workflowSchedule.sessionId, params.sessionId),
          isNotNull(workflowSchedule.topic),
        ),
      ),
  );
  if ((existing?.count ?? 0) >= MAX_EVENT_TRIGGERS) {
    throw new InvalidEventTriggerError(
      `This session already has ${MAX_EVENT_TRIGGERS} event triggers; delete one first`,
    );
  }

  const now = new Date();
  const [created] = await s.db
    .insert(workflowSchedule)
    .values({
      id: createId("workflowSchedule"),
      documentId: null,
      prompt: checkedPrompt(params.prompt),
      sessionId: params.sessionId,
      topic: checkedTopic(params.topic),
      eventMatch: checkedMatch(params.match),
      quiet: params.quiet,
      cronExpression: null,
      timezone: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
      createdBy: params.createdBy,
    })
    .returning();
  if (!created || created.topic === null || created.prompt === null) {
    throw new Error("Failed to create event trigger");
  }
  return { ...created, topic: created.topic, match: eventMatchOf(created) };
}

/** Deletes `id` if it is an agent trigger `createdBy` owns; false when there is none. */
export async function deleteAgentTrigger(
  s: SpaceStore,
  id: string,
  createdBy: string,
): Promise<boolean> {
  const deleted = await s.db
    .delete(workflowSchedule)
    .where(
      and(
        eq(workflowSchedule.id, id),
        isNotNull(workflowSchedule.prompt),
        eq(workflowSchedule.createdBy, createdBy),
      ),
    )
    .returning({ id: workflowSchedule.id });
  return deleted.length > 0;
}
