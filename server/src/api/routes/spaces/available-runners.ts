import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { channelOfBotPrincipal, Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";
import { agentRunners, jobRunners, runnerTarget } from "#runners/runners.ts";

async function scopeUser(
  platform: Platform,
  spaceId: string,
  auth: Awaited<ReturnType<typeof authenticateJobTokenOrSpaceRole>>,
): Promise<string | null> {
  if (auth.type === "user") return auth.user.id;
  if (!auth.userId) return null;
  const channelId = channelOfBotPrincipal(auth.userId);
  if (!channelId) return auth.userId;
  const channel = await invoke({ platform, spaceId }, "chat.get", {
    sessionId: channelId,
  });
  return channel?.createdBy ?? null;
}

/**
 * List where the caller can run jobs or agents
 *
 * @tag Jobs
 * @jobToken
 */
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
    const userId = await scopeUser(context.var.platform, spaceId, auth);
    if (!userId)
      throw forbiddenResponse("Runs here are a user's; this job token has none");
    const scope = { spaceId, userId };
    if (kind === "jobs") {
      const runners = await jobRunners(context.var.platform, scope);
      return jsonResponse({ runners: runners.map((runner) => runner.name) });
    }
    const targets = (await agentRunners(context.var.platform, scope)).map(runnerTarget);
    return jsonResponse({
      runners: targets.map((target) => target.name),
      agents: Object.fromEntries(targets.map((target) => [target.name, target.agents])),
      targets,
    });
  }, "Failed to list runners");
