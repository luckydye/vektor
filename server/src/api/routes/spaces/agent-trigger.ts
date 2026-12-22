import { invalidateEventTriggers } from "#agent/chat/eventTriggers.ts";
import {
  jsonResponse,
  notFoundResponse,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { requireTriggerOwner } from "./agent-triggers.ts";

/**
 * Delete an agent trigger
 *
 * @tag AI
 * @jobToken
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const triggerId = requireParam(context.var.params, "triggerId");
    const userId = await requireTriggerOwner(context, spaceId);
    const store = { platform: context.var.platform, spaceId };
    if (!(await invoke(store, "schedules.deleteAgent", { id: triggerId }, { userId }))) {
      throw notFoundResponse("Agent trigger");
    }
    invalidateEventTriggers(spaceId);
    return jsonResponse({ success: true });
  }, "Failed to delete agent trigger");
