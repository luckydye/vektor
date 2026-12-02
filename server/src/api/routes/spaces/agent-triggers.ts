/**
 * /api/v1/spaces/:spaceId/agent-triggers
 *
 * GET:  list the caller's agent triggers
 * POST: create a trigger that gives the agent a prompt at a due time, as a new
 *       chat session of the caller or as a post in `sessionId`, or that watches
 *       a realtime topic and posts the matching event there
 *
 * Body: {
 *   prompt: string,
 *   sessionId?: string,       // a bot's channel or thread to post into

 *   runAt?: string,           // ISO 8601 instant, for a one-shot trigger
 *   cronExpression?: string,  // standard 5-field cron, for a recurring one
 *   timezone?: string,        // IANA timezone for the cron expression
 *   topic?: string,           // a realtime topic, for an event trigger
 *   match?: object,           // JSON pattern over the event's data
 *   quiet?: boolean           // note the event instead of starting a round
 * }
 */

import { authenticateJobTokenOrSpaceRole, requireChatSession } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { invalidateEventTriggers } from "#agent/eventTriggers.ts";
import { openSpaceStore } from "#db/client/store.ts";
import {
  type AgentSchedule,
  createAgentSchedule,
  createEventTrigger,
  eventMatchOf,
  InvalidEventTriggerError,
  listAgentTriggers,
} from "#db/space/agentSchedules.ts";
import { validateCronExpression } from "#db/space/workflowSchedules.ts";

/** The user a trigger belongs to; a job token without one has no chat history to run in. */
export async function requireTriggerOwner(
  context: ApiContext,
  spaceId: string,
): Promise<string> {
  const auth = await authenticateJobTokenOrSpaceRole(
    context.var.platform,
    context.var.credentials,
    spaceId,
    Permission.EDITOR,
  );
  const userId = auth.type === "user" ? auth.user.id : auth.userId;
  if (!userId) {
    throw forbiddenResponse("Agent triggers belong to a user; this job token has none");
  }
  return userId;
}

export function toAgentTriggerDto(trigger: AgentSchedule) {
  return {
    id: trigger.id,
    prompt: trigger.prompt,
    sessionId: trigger.sessionId,
    cronExpression: trigger.cronExpression,
    timezone: trigger.timezone,
    topic: trigger.topic,
    match: eventMatchOf(trigger),
    quiet: trigger.quiet,
    enabled: trigger.enabled,
    nextRunAt: trigger.nextRunAt?.toISOString() ?? null,
    lastRunAt: trigger.lastRunAt?.toISOString() ?? null,
  };
}

/**
 * List the caller's agent triggers
 *
 * @tag AI
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const userId = await requireTriggerOwner(context, spaceId);
    const store = await openSpaceStore(context.var.platform, spaceId);
    const triggers = await listAgentTriggers(store, userId);
    return jsonResponse({ triggers: triggers.map(toAgentTriggerDto) });
  }, "Failed to list agent triggers");

/**
 * Create an agent trigger
 *
 * @tag AI
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const userId = await requireTriggerOwner(context, spaceId);
    const { prompt, runAt, cronExpression, timezone, sessionId, topic, match, quiet } =
      await parseJsonBody(context.req.raw);

    if (typeof prompt !== "string" || !prompt.trim()) {
      throw badRequestResponse("prompt is required and must be a non-empty string");
    }
    if (sessionId !== undefined && typeof sessionId !== "string") {
      throw badRequestResponse("sessionId must be a string");
    }
    // Checked again when it fires: the trigger posts as its creator.
    const postedTo =
      sessionId === undefined
        ? undefined
        : await requireChatSession(
            context.var.platform,
            context.var.credentials,
            spaceId,
            sessionId,
            "post",
          );
    if (topic !== undefined) {
      if (typeof topic !== "string") throw badRequestResponse("topic must be a string");
      if (sessionId === undefined || !postedTo) {
        throw badRequestResponse("An event trigger needs a sessionId to post into");
      }
      if (postedTo.session.visibility !== "space") {
        throw badRequestResponse("An event trigger posts into a bot channel or thread");
      }
      if (runAt !== undefined || cronExpression !== undefined || timezone !== undefined) {
        throw badRequestResponse("Give a topic or a time, not both");
      }
      if (quiet !== undefined && typeof quiet !== "boolean") {
        throw badRequestResponse("quiet must be a boolean");
      }
      try {
        const trigger = await createEventTrigger(
          await openSpaceStore(context.var.platform, spaceId),
          {
            sessionId,
            topic,
            prompt,
            match,
            quiet: quiet === true,
            createdBy: userId,
          },
        );
        invalidateEventTriggers(spaceId);
        return jsonResponse({ trigger: toAgentTriggerDto(trigger) });
      } catch (error) {
        if (error instanceof InvalidEventTriggerError) {
          throw badRequestResponse(error.message);
        }
        throw error;
      }
    }
    if (quiet !== undefined) {
      throw badRequestResponse("quiet needs a topic");
    }
    if ((runAt === undefined) === (cronExpression === undefined)) {
      throw badRequestResponse("Give exactly one of runAt and cronExpression");
    }
    if (timezone !== undefined && typeof timezone !== "string") {
      throw badRequestResponse("timezone must be a string");
    }

    let due: Date | undefined;
    if (runAt !== undefined) {
      due = typeof runAt === "string" ? new Date(runAt) : undefined;
      if (!due || Number.isNaN(due.getTime())) {
        throw badRequestResponse("runAt must be an ISO 8601 date-time");
      }
      if (due.getTime() <= Date.now()) {
        throw badRequestResponse("runAt must be in the future");
      }
    } else {
      if (typeof cronExpression !== "string") {
        throw badRequestResponse("cronExpression must be a string");
      }
      const validation = validateCronExpression(cronExpression, timezone);
      if (!validation.valid) {
        throw badRequestResponse(`Invalid cron expression: ${validation.message}`);
      }
    }

    const store = await openSpaceStore(context.var.platform, spaceId);
    const trigger = await createAgentSchedule(store, {
      prompt,
      sessionId,
      runAt: due,
      cronExpression: typeof cronExpression === "string" ? cronExpression : undefined,
      timezone,
      createdBy: userId,
    });
    return jsonResponse({ trigger: toAgentTriggerDto(trigger) });
  }, "Failed to create agent trigger");
