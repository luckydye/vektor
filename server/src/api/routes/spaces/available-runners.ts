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
import { jobRunners } from "#runners/runners.ts";

async function scopeUser(
  spaceId: string,
  auth: Awaited<ReturnType<typeof authenticateJobTokenOrSpaceRole>>,
): Promise<string | null> {
  if (auth.type === "user") return auth.user.id;
  if (!auth.userId) return null;
  const channelId = channelOfBotPrincipal(auth.userId);
  if (!channelId) return auth.userId;
  const channel = await invoke(spaceId, "chat.get", {
    sessionId: channelId,
  });
  return channel?.createdBy ?? null;
}

/**
 * List where the caller can run jobs
 *
 * @tag Jobs
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    if (new URL(context.req.url).searchParams.get("for") !== "jobs") {
      throw badRequestResponse('for must be "jobs"');
    }
    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );
    const userId = await scopeUser(spaceId, auth);
    if (!userId)
      throw forbiddenResponse("Runs here are a user's; this job token has none");
    const runners = await jobRunners(context.var.services.fetch, { spaceId, userId });
    return jsonResponse({ runners: runners.map((runner) => runner.name) });
  }, "Failed to list runners");
