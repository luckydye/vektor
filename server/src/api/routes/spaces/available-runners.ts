import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { agentRunners, jobRunners } from "#runners/runners.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const kind = new URL(context.req.url).searchParams.get("for");
    if (kind !== "jobs" && kind !== "agents") {
      throw badRequestResponse('for must be "jobs" or "agents"');
    }
    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );
    const userId = auth.type === "user" ? auth.user.id : auth.userId;
    if (!userId)
      throw forbiddenResponse("Runs here are a user's; this job token has none");
    const scope = { spaceId, userId };
    if (kind === "jobs") {
      const runners = await jobRunners(context.var.platform, scope);
      return jsonResponse({ runners: runners.map((runner) => runner.name) });
    }
    const runners = await agentRunners(context.var.platform, scope);
    return jsonResponse({
      runners: runners.map((runner) => runner.name),
      agents: Object.fromEntries(
        runners.map((runner) => [runner.name, runner.description.agents]),
      ),
    });
  }, "Failed to list runners");
