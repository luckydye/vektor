import { parseCronExpression } from "cron-schedule";
import { invoke } from "#core/client.ts";
import { type SpaceStore, wakeSpaceAfterCommit } from "#db/client/store.ts";
import type { WorkflowSchedule } from "#db/schema/space.ts";

export type { WorkflowSchedule };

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

/** A schedule that runs a workflow document, as opposed to an agent prompt. */
type WorkflowDocumentSchedule = WorkflowSchedule & { documentId: string };

function toDocumentSchedule(row: CoreWorkflowSchedule): WorkflowDocumentSchedule {
  const schedule = toWorkflowSchedule(row);
  if (schedule.documentId === null) {
    throw new Error("Workflow schedule lost its workflow document");
  }
  return { ...schedule, documentId: schedule.documentId };
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** Validates the zone name before a schedule stores it. */
function zoneFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = zoneFormatters.get(timezone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  zoneFormatters.set(timezone, formatter);
  return formatter;
}

export function validateCronExpression(
  expression: string,
  timezone?: string | null,
): { valid: true } | { valid: false; message: string } {
  try {
    parseCronExpression(expression);
    if (timezone) zoneFormatter(timezone);
    return { valid: true };
  } catch (error) {
    return {
      valid: false,
      message: error instanceof Error ? error.message : "Invalid cron expression",
    };
  }
}

export async function createWorkflowSchedule(
  s: SpaceStore,
  params: {
    documentId: string;
    cronExpression: string;
    timezone?: string | null;
    inputs?: Record<string, unknown> | null;
    enabled?: boolean;
    createdBy: string;
  },
): Promise<WorkflowDocumentSchedule> {
  const created = await invoke<CoreWorkflowSchedule>(
    s,
    "schedules.create",
    {
      documentId: params.documentId,
      cronExpression: params.cronExpression,
      timezone: params.timezone,
      inputs: params.inputs,
      enabled: params.enabled,
    },
    { userId: params.createdBy },
  );
  wakeSpaceAfterCommit(s);
  return toDocumentSchedule(created);
}

export async function getWorkflowSchedule(
  s: SpaceStore,
  id: string,
): Promise<(WorkflowDocumentSchedule & { cronExpression: string }) | null> {
  const row = await invoke<CoreWorkflowSchedule | null>(s, "schedules.get", {
    id,
  });
  if (!row) return null;
  const schedule = toWorkflowSchedule(row);
  // Property-owned one-shot schedules are edited through their property.
  if (schedule.cronExpression === null || schedule.documentId === null) return null;
  return {
    ...schedule,
    cronExpression: schedule.cronExpression,
    documentId: schedule.documentId,
  };
}

export async function listWorkflowSchedules(
  s: SpaceStore,
): Promise<WorkflowDocumentSchedule[]> {
  const rows = await invoke<CoreWorkflowSchedule[]>(s, "schedules.list");
  return rows.map(toDocumentSchedule);
}

export async function updateWorkflowSchedule(
  s: SpaceStore,
  id: string,
  params: {
    cronExpression?: string;
    timezone?: string | null;
    inputs?: Record<string, unknown> | null;
    enabled?: boolean;
  },
): Promise<WorkflowDocumentSchedule> {
  const args: Record<string, unknown> = { id };
  if (params.cronExpression !== undefined) {
    args.cronExpression = params.cronExpression;
  }
  if (params.timezone !== undefined) {
    args.timezone = params.timezone;
    args.timezoneSet = true;
  }
  if (params.inputs !== undefined) {
    args.inputs = params.inputs;
    args.inputsSet = true;
  }
  if (params.enabled !== undefined) args.enabled = params.enabled;

  const row = await invoke<CoreWorkflowSchedule | null>(s, "schedules.update", args);
  if (!row) {
    throw new Error("Workflow schedule not found");
  }

  wakeSpaceAfterCommit(s);
  return toDocumentSchedule(row);
}

/** The earliest time an enabled schedule is due, or null when none is. */
export async function nextWorkflowScheduleAt(s: SpaceStore): Promise<Date | null> {
  const next = await invoke<number | null>(s, "schedules.nextAt");
  return next === null ? null : new Date(next * 1000);
}

/**
 * Claim due schedules with a guarded update: advance recurring schedules,
 * disable one-shots, and record last_run_at. Missed recurring occurrences
 * (e.g. server was down) collapse into a single fire.
 */
export async function claimDueWorkflowSchedules(
  s: SpaceStore,
  _now: Date = new Date(),
): Promise<WorkflowSchedule[]> {
  // The core claims against its own clock; `now` is kept for the caller's shape.
  const rows = await invoke<CoreWorkflowSchedule[]>(s, "schedules.claimDue");
  return rows.map(toWorkflowSchedule);
}

export function parseWorkflowScheduleInputs(
  schedule: WorkflowSchedule,
): Record<string, unknown> {
  if (!schedule.inputs) return {};
  try {
    const parsed = JSON.parse(schedule.inputs) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function toWorkflowScheduleDto(schedule: WorkflowDocumentSchedule) {
  return {
    id: schedule.id,
    documentId: schedule.documentId,
    cronExpression: schedule.cronExpression,
    timezone: schedule.timezone,
    inputs: parseWorkflowScheduleInputs(schedule),
    enabled: schedule.enabled,
    nextRunAt: schedule.nextRunAt,
    lastRunAt: schedule.lastRunAt,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
    createdBy: schedule.createdBy,
  };
}
