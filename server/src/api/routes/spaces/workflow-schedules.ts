import { verifyAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import {
  badRequestResponse,
  jsonResponse,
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
 * List workflow schedules
 *
 * @tag Workflows
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const schedules = await invoke(spaceId, "schedules.list");
    const docIds = [
      ...new Set(
        schedules
          .map((schedule) => schedule.documentId)
          .filter((id): id is string => id !== null),
      ),
    ];
    const readable =
      docIds.length > 0
        ? await filterReadableResources(
            context.var.services,
            spaceId,
            ResourceType.DOCUMENT,
            docIds,
            {
              userId: user.id,
              userGroups: (
                await resolveIdentity(context.var.services.identity, user.id)
              ).groups,
            },
          )
        : new Set<string>();
    const visible = schedules.filter(
      (schedule) => schedule.documentId === null || readable.has(schedule.documentId),
    );

    return jsonResponse({ schedules: visible.map(toWorkflowScheduleDto) });
  }, "Failed to list workflow schedules");

/**
 * Create a workflow schedule
 *
 * @tag Workflows
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const body = await parseJsonBody(context.req.raw);
    const { documentId, cronExpression, timezone, inputs, enabled } = body;

    if (!documentId || typeof documentId !== "string") {
      throw badRequestResponse("documentId is required and must be a string");
    }

    if (!cronExpression || typeof cronExpression !== "string") {
      throw badRequestResponse("cronExpression is required and must be a string");
    }

    if (timezone !== undefined && timezone !== null && typeof timezone !== "string") {
      throw badRequestResponse("timezone must be a string");
    }

    if (
      inputs !== undefined &&
      inputs !== null &&
      (typeof inputs !== "object" || Array.isArray(inputs))
    ) {
      throw badRequestResponse("inputs must be an object");
    }

    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw badRequestResponse("enabled must be a boolean");
    }

    const validation = validateCronExpression(cronExpression, timezone);
    if (!validation.valid) {
      throw badRequestResponse(`Invalid cron expression: ${validation.message}`);
    }

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.EDITOR,
    );

    const doc = await invoke(spaceId, "documents.get", { id: documentId });
    if (!doc) {
      throw badRequestResponse(`Document "${documentId}" not found`);
    }
    if (doc.type !== "workflow") {
      throw badRequestResponse("Document type must be 'workflow'");
    }

    const schedule = await invoke(
      spaceId,
      "schedules.create",
      {
        documentId,
        cronExpression,
        timezone,
        inputs: inputs as Record<string, unknown> | null | undefined,
        enabled,
      },
      { userId: user.id },
    );

    return jsonResponse({ schedule: toWorkflowScheduleDto(schedule) });
  }, "Failed to create workflow schedule");
