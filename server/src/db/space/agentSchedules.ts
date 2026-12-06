import { invoke } from "#core/client.ts";
import { type SpaceStore, wakeSpaceAfterCommit } from "#db/client/store.ts";
import type { WorkflowSchedule } from "#db/schema/space.ts";

/**
 * Agent triggers are rows of the workflow schedule table that carry a prompt
 * instead of a workflow document: a due time (the cron scheduler claims and
 * fires those) or a realtime topic (the event trigger runner posts their event).
 */
export type AgentSchedule = WorkflowSchedule & { prompt: string };

/** An agent trigger that watches a realtime topic, with its stored pattern parsed. */
export type EventTrigger = AgentSchedule & {
  topic: string;
  match: unknown;
  sessionId: string;
};

const isAgentSchedule = (schedule: WorkflowSchedule): schedule is AgentSchedule =>
  schedule.prompt !== null;

type CoreWorkflowSchedule = Omit<
  WorkflowSchedule,
  "nextRunAt" | "lastRunAt" | "createdAt" | "updatedAt"
> & {
  nextRunAt: number | null;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
};

function toWorkflowSchedule(row: CoreWorkflowSchedule): WorkflowSchedule {
  return {
    ...row,
    nextRunAt: row.nextRunAt === null ? null : new Date(row.nextRunAt * 1000),
    lastRunAt: row.lastRunAt === null ? null : new Date(row.lastRunAt * 1000),
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

export class InvalidEventTriggerError extends Error {}

function invalidEventTrigger(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("invalid: ")) {
    throw new InvalidEventTriggerError(message.slice("invalid: ".length));
  }
  throw error;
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
  const created = await invoke<CoreWorkflowSchedule>(
    s,
    "schedules.createAgent",
    {
      prompt: params.prompt,
      sessionId: params.sessionId,
      runAt: params.runAt,
      cronExpression: params.cronExpression,
      timezone: params.timezone,
    },
    { userId: params.createdBy },
  );
  const schedule = toWorkflowSchedule(created);
  if (!isAgentSchedule(schedule)) {
    throw new Error("Failed to create agent schedule");
  }
  wakeSpaceAfterCommit(s);
  return schedule;
}

export async function listAgentTriggers(
  s: SpaceStore,
  createdBy: string,
): Promise<AgentSchedule[]> {
  const rows = await invoke<CoreWorkflowSchedule[]>(s, "schedules.listAgent", {
    createdBy,
  });
  return rows.map(toWorkflowSchedule).filter(isAgentSchedule);
}

/** Every event trigger in the space, for the process that dispatches its realtime events. */
export async function listEventTriggers(s: SpaceStore): Promise<EventTrigger[]> {
  const rows = await invoke<CoreWorkflowSchedule[]>(s, "schedules.listEventTriggers");
  return rows.map((row) => {
    const schedule = toWorkflowSchedule(row);
    if (
      schedule.topic === null ||
      schedule.prompt === null ||
      schedule.sessionId === null
    ) {
      throw new Error("An event trigger lost its topic, prompt or session");
    }
    return {
      ...schedule,
      prompt: schedule.prompt,
      topic: schedule.topic,
      sessionId: schedule.sessionId,
      match: eventMatchOf(schedule),
    };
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
  let created: CoreWorkflowSchedule;
  try {
    created = await invoke<CoreWorkflowSchedule>(
      s,
      "schedules.createEventTrigger",
      {
        sessionId: params.sessionId,
        topic: params.topic,
        prompt: params.prompt,
        match: params.match,
        quiet: params.quiet,
      },
      { userId: params.createdBy },
    );
  } catch (error) {
    invalidEventTrigger(error);
  }

  const schedule = toWorkflowSchedule(created);
  if (
    schedule.topic === null ||
    schedule.prompt === null ||
    schedule.sessionId === null
  ) {
    throw new Error("Failed to create event trigger");
  }
  return {
    ...schedule,
    prompt: schedule.prompt,
    topic: schedule.topic,
    sessionId: schedule.sessionId,
    match: eventMatchOf(schedule),
  };
}

/** Deletes `id` if it is an agent trigger `createdBy` owns; false when there is none. */
export async function deleteAgentTrigger(
  s: SpaceStore,
  id: string,
  createdBy: string,
): Promise<boolean> {
  return invoke<boolean>(s, "schedules.deleteAgent", { id }, { userId: createdBy });
}
