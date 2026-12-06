import { parseCronExpression } from "cron-schedule";
import { invoke } from "#core/client.ts";
import { type SpaceStore, wakeSpaceAfterCommit } from "#db/client/store.ts";
import type { WorkflowSchedule } from "#db/schema/space.ts";
import { InvalidDocumentPropertyPatchError } from "#documents/properties.ts";

export type { WorkflowSchedule };

/** A resolved property trigger; the scheduler never reads its definition. */
export interface PropertyWorkflowSchedule {
  propertyKey: string;
  workflowId: string;
  runAt: Date | null;
  /** Only an explicit trigger write changes its execution identity. */
  triggerWritten: boolean;
  changed: boolean;
}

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
export type WorkflowDocumentSchedule = WorkflowSchedule & { documentId: string };

function toDocumentSchedule(row: CoreWorkflowSchedule): WorkflowDocumentSchedule {
  const schedule = toWorkflowSchedule(row);
  if (schedule.documentId === null) {
    throw new Error("Workflow schedule lost its workflow document");
  }
  return { ...schedule, documentId: schedule.documentId };
}

function invalidPropertyTrigger(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const stripped = message.replace(/^invalid: /, "");
  if (stripped.includes("needs a user to run its workflow as")) {
    throw new InvalidDocumentPropertyPatchError(stripped);
  }
  throw error;
}

/**
 * Reconcile a document's complete set of property-owned schedules. The caller
 * supplies the transaction that writes the properties, so both commit together.
 */
export async function syncPropertyWorkflowSchedules(
  s: SpaceStore,
  sourceDocumentId: string,
  desired: PropertyWorkflowSchedule[],
  userId: string | undefined,
): Promise<void> {
  try {
    await invoke(
      s,
      "schedules.syncProperty",
      { sourceDocumentId, desired },
      userId ? { userId } : undefined,
    );
  } catch (error) {
    invalidPropertyTrigger(error);
  }
  wakeSpaceAfterCommit(s);
}

/** Move a schedule's source without changing its due time or consumed state. */
export async function renamePropertyWorkflowSchedule(
  s: SpaceStore,
  sourceDocumentId: string,
  from: string,
  to: string,
): Promise<void> {
  await invoke(s, "schedules.renameProperty", {
    sourceDocumentId,
    from,
    to,
  });
}

/**
 * cron-schedule evaluates expressions in the process's local time and has no
 * timezone option, but a schedule carries an IANA zone. The two are bridged by
 * handing the library a Date whose *local* fields spell the target zone's wall
 * clock and mapping the wall clock it returns back onto a real instant.
 *
 * The one wall clock this cannot represent is one that falls in the process
 * zone's own spring-forward gap: `new Date(y, m, d, 2, 30)` under a zone that
 * skips 02:30 yields 03:30, so that occurrence lands an hour late. Running the
 * server in UTC removes the gap and with it the edge case.
 */
type WallClock = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** Throws `RangeError` if `timezone` is not a known IANA zone. */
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

function wallClockIn(instant: Date, timezone: string): WallClock {
  const parts = zoneFormatter(timezone).formatToParts(instant);
  const field = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second"),
  };
}

function localWallClock(date: Date): WallClock {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
  };
}

/** A Date whose local fields read back as `wallClock`. */
function asLocalDate(wallClock: WallClock): Date {
  return new Date(
    wallClock.year,
    wallClock.month - 1,
    wallClock.day,
    wallClock.hour,
    wallClock.minute,
    wallClock.second,
  );
}

function asUtcMs(wallClock: WallClock): number {
  return Date.UTC(
    wallClock.year,
    wallClock.month - 1,
    wallClock.day,
    wallClock.hour,
    wallClock.minute,
    wallClock.second,
  );
}

/** Offset of `timezone` from UTC at `instant`, in milliseconds. */
function zoneOffsetMs(instant: Date, timezone: string): number {
  // Wall clocks are whole seconds, so the sub-second part of `instant` has to
  // come off both sides or it shows up as offset.
  return (
    asUtcMs(wallClockIn(instant, timezone)) - Math.floor(instant.getTime() / 1000) * 1000
  );
}

/** The instant at which `timezone`'s wall clock reads `wallClock`. */
function instantIn(wallClock: WallClock, timezone: string): Date {
  const utcMs = asUtcMs(wallClock);
  // The offset to subtract depends on the instant being solved for, so start
  // from the offset at the naive UTC reading and re-resolve once against the
  // candidate. Two passes settle every zone whose DST shift is under a day.
  const candidate = utcMs - zoneOffsetMs(new Date(utcMs), timezone);
  return new Date(utcMs - zoneOffsetMs(new Date(candidate), timezone));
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

/** Next occurrence of the cron expression strictly after `from`. */
export function computeNextRunAt(
  expression: string,
  timezone?: string | null,
  from: Date = new Date(),
): Date {
  const cron = parseCronExpression(expression);
  if (!timezone) return cron.getNextDate(from);
  const next = cron.getNextDate(asLocalDate(wallClockIn(from, timezone)));
  return instantIn(localWallClock(next), timezone);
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

export async function deleteWorkflowSchedule(s: SpaceStore, id: string): Promise<void> {
  await invoke(s, "schedules.delete", { id });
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
