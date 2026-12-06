import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { maxWeeklyAITokens } from "#db/space/aiConfig.ts";
import { getAIUsage, setAIWeeklyTokenLimit } from "#db/space/aiUsage.ts";
import type { Platform } from "#platform/platform.ts";

/** Read this space's current UTC-week estimated token usage and limits.
 * @tag AI
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );
    return jsonResponse(
      await getAIUsage(await openSpaceStore(context.var.platform, spaceId)),
    );
  }, "Failed to read AI usage");

/** Set a space budget up to the operator's maximum.
 * @tag AI
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );
    const body = await parseJsonBody<{ limit?: number }>(context.req.raw);
    const limit = body && typeof body === "object" ? body.limit : undefined;
    const maxLimit = maxWeeklyAITokens();
    if (
      limit === undefined ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (maxLimit !== null && limit > maxLimit)
    ) {
      throw badRequestResponse(
        maxLimit === null
          ? "limit must be a positive integer"
          : `limit must be a positive integer at most ${maxLimit}`,
      );
    }
    const store = await openSpaceStore(context.var.platform, spaceId);
    await setAIWeeklyTokenLimit(store, limit);
    return jsonResponse(await getAIUsage(store));
  }, "Failed to update AI limit");
