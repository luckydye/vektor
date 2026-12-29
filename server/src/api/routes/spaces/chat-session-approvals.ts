import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { requireChatSession } from "#chat/access.ts";
import { decideApproval } from "#chat/approvals.ts";
import { requestChatApproval } from "#chat/turns.ts";

/**
 * Approve or deny what the agent asked for in this conversation
 *
 * Only a signed-in person can: a job token, which the agent itself holds, is refused.
 *
 * @tag AI
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { services, credentials } = context.var;
    if (credentials.jobToken) throw forbiddenResponse("Only a person can decide this");
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    await requireChatSession(services, credentials, spaceId, sessionId, "edit");

    const { id, approved } = await parseJsonBody<Record<string, unknown>>(
      context.req.raw,
    );
    if (typeof id !== "string" || typeof approved !== "boolean") {
      throw badRequestResponse("id and approved are required");
    }
    const decision = approved ? "approved" : "denied";
    if (!decideApproval({ spaceId, sessionId }, id, decision, user.name)) {
      throw errorResponse("This is no longer waiting for a decision", 409);
    }
    return jsonResponse({ decision });
  }, "Failed to decide the approval");

/**
 * Ask a person in this conversation to approve an action and wait for their decision
 *
 * Called by an external/local agent via `vektor mcp`.
 *
 * @tag AI
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { services, credentials } = context.var;
    if (!credentials.jobToken) {
      throw forbiddenResponse("Only an agent can request approval");
    }
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    await requireChatSession(services, credentials, spaceId, sessionId, "edit");

    const { action, details } = await parseJsonBody<Record<string, unknown>>(
      context.req.raw,
    );
    if (typeof action !== "string" || !action.trim()) {
      throw badRequestResponse("action is required");
    }
    const result = await requestChatApproval(
      spaceId,
      sessionId,
      { action, details: typeof details === "string" ? details : "" },
      context.req.raw.signal,
    );
    return jsonResponse({ result });
  }, "Failed to request approval");
