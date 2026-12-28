import { canAccess, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import {
  toWorkflowScheduleDto,
  validateCronExpression,
} from "#jobs/workflowSchedules.ts";

/**
 * Read one workflow schedule
 *
 * @tag Workflows
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const scheduleId = requireParam(context.var.params, "scheduleId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const schedule = await invoke(spaceId, "schedules.get", { id: scheduleId });

    if (!schedule) {
      throw notFoundResponse("Workflow schedule");
    }

    if (schedule.documentId) {
      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.DOCUMENT, id: schedule.documentId },
        user.id,
        Permission.VIEWER,
      );
    }

    return jsonResponse({ schedule: toWorkflowScheduleDto(schedule) });
  }, "Failed to get workflow schedule");

/**
 * Update a workflow schedule
 *
 * @tag Workflows
 * @body
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const scheduleId = requireParam(context.var.params, "scheduleId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const existing = await invoke(spaceId, "schedules.get", { id: scheduleId });

    if (!existing) {
      throw notFoundResponse("Workflow schedule");
    }

    if (existing.documentId) {
      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.DOCUMENT, id: existing.documentId },
        user.id,
        Permission.EDITOR,
      );
    }

    if (existing.createdBy !== user.id) {
      throw forbiddenResponse("Only the schedule creator can modify this schedule");
    }

    const body = await parseJsonBody(context.req.raw);
    const { cronExpression, timezone, inputs, enabled } = body;

    if (cronExpression !== undefined && typeof cronExpression !== "string") {
      throw badRequestResponse("cronExpression must be a string");
    }

    if (timezone !== undefined && timezone !== null && typeof timezone !== "string") {
      throw badRequestResponse("timezone must be a string or null");
    }

    if (
      inputs !== undefined &&
      inputs !== null &&
      (typeof inputs !== "object" || Array.isArray(inputs))
    ) {
      throw badRequestResponse("inputs must be an object or null");
    }

    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw badRequestResponse("enabled must be a boolean");
    }

    if (cronExpression !== undefined || timezone !== undefined) {
      const validation = validateCronExpression(
        cronExpression ?? existing.cronExpression,
        timezone !== undefined ? timezone : existing.timezone,
      );
      if (!validation.valid) {
        throw badRequestResponse(`Invalid cron expression: ${validation.message}`);
      }
    }

    const schedule = await invoke(spaceId, "schedules.update", {
      id: scheduleId,
      cronExpression,
      timezone,
      inputs: inputs as Record<string, unknown> | null | undefined,
      enabled,
    });

    if (!schedule) throw notFoundResponse("Workflow schedule");

    return jsonResponse({ schedule: toWorkflowScheduleDto(schedule) });
  }, "Failed to update workflow schedule");

/**
 * Delete a workflow schedule
 *
 * @tag Workflows
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const scheduleId = requireParam(context.var.params, "scheduleId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const schedule = await invoke(spaceId, "schedules.get", { id: scheduleId });

    if (!schedule) {
      throw notFoundResponse("Workflow schedule");
    }

    if (schedule.documentId) {
      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.DOCUMENT, id: schedule.documentId },
        user.id,
        Permission.EDITOR,
      );
    }

    if (schedule.createdBy !== user.id) {
      const isOwner = await canAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.OWNER,
      );
      if (!isOwner) {
        throw forbiddenResponse(
          "Only the schedule creator or a space owner can delete this schedule",
        );
      }
    }

    await invoke(spaceId, "schedules.delete", { id: scheduleId });

    return jsonResponse({ success: true });
  }, "Failed to delete workflow schedule");
