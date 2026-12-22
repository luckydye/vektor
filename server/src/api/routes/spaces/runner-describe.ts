import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { describeRunner } from "#runners/runners.ts";

/**
 * Describe a runner
 *
 * A runner that refuses `describe` offers no agents.
 *
 * @tag Jobs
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
      Permission.OWNER,
    );
    const runnerId = requireParam(context.var.params, "runnerId");
    const runner = (await invoke(spaceId, "runners.listWithSecrets")).find(
      (r) => r.id === runnerId,
    );
    if (!runner) throw notFoundResponse("Runner");
    let description: Awaited<ReturnType<typeof describeRunner>>;
    try {
      description = await describeRunner(context.var.services.fetch, runner);
    } catch (error) {
      throw badRequestResponse(
        `Runner "${runner.name}" could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await invoke(spaceId, "runners.setDescription", { id: runner.id, description });
    const { secret: _, ...summary } = runner;
    return jsonResponse({ runner: { ...summary, description } });
  }, "Failed to describe runner");
