import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  createdResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { nodeRegistry } from "#runners/nodes/registry.ts";

/**
 * List the space's runners and the caller's nodes
 *
 * @tag Jobs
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
    const store = { platform: context.var.platform, spaceId };
    return jsonResponse({
      runners: await invoke(store, "runners.list"),
      nodes: nodeRegistry.listNodes({ spaceId, userId: user.id }),
    });
  }, "Failed to list runners");

/**
 * Register a job runner
 *
 * The answer carries the secret the server sends the runner as a bearer
 * token; it is not shown again.
 *
 * @tag Jobs
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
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
    const body = await parseJsonBody<{ name?: unknown; url?: unknown }>(context.req.raw);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 64)
      throw badRequestResponse("name must be 1–64 characters");
    const url =
      typeof body.url === "string" && URL.canParse(body.url) ? new URL(body.url) : null;
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      throw badRequestResponse("url must be an http(s) URL");
    }
    const store = { platform: context.var.platform, spaceId };
    const { secret, ...runner } = await invoke(
      store,
      "runners.create",
      { name, url: url.href },
      { userId: user.id },
    );
    return createdResponse({ runner, secret });
  }, "Failed to register runner");
