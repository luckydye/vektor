import { detectLocalAgents } from "#agent/localAgents.ts";
import { jsonResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

/**
 * List local AI CLI agents detected on this machine (no-auth local mode only).
 *
 * @tag AI
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);
    return jsonResponse({ agents: detectLocalAgents() });
  }, "Failed to list local agents");
