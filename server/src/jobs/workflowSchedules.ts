import { parseCronExpression } from "cron-schedule";
import type { DocumentSchedule, WorkflowSchedule } from "#core/types.ts";

export function validateCronExpression(
  expression: string,
  timezone?: string | null,
): { valid: true } | { valid: false; message: string } {
  try {
    parseCronExpression(expression);
    if (timezone) new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return { valid: true };
  } catch (error) {
    return {
      valid: false,
      message: error instanceof Error ? error.message : "Invalid cron expression",
    };
  }
}

export function parseWorkflowScheduleInputs(
  schedule: WorkflowSchedule,
): Record<string, unknown> {
  return schedule.inputs === null ? {} : JSON.parse(schedule.inputs);
}

export function toWorkflowScheduleDto(schedule: DocumentSchedule) {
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
