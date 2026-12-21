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
import { sanitizeSecretName } from "#utils/secretName.ts";

/**
 * List the space's secret names
 *
 * @tag Secrets
 * @note Secret values are write-only: a read answers with names, never values.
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
    const secrets = await invoke(store, "secrets.list");
    return jsonResponse({ secrets });
  }, "Failed to list secrets");

/**
 * Create a secret
 *
 * @tag Secrets
 * @note Secret values are write-only: a read answers with names, never values.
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

    const body = await parseJsonBody<{
      name?: string;
      value?: string;
      description?: string | null;
    }>(context.req.raw);

    if (typeof body.name !== "string") {
      throw badRequestResponse("name is required");
    }
    if (typeof body.value !== "string") {
      throw badRequestResponse("value is required");
    }

    let name: string;
    try {
      name = sanitizeSecretName(body.name);
    } catch (error) {
      throw badRequestResponse(
        error instanceof Error ? error.message : "Invalid secret name",
      );
    }
    const description =
      body.description === undefined || body.description === null
        ? null
        : String(body.description).trim();

    const store = { platform: context.var.platform, spaceId };
    const secret = await invoke(
      store,
      "secrets.set",
      { name, value: body.value, description },
      { userId: user.id },
    );
    return createdResponse({ secret });
  }, "Failed to save secret");
