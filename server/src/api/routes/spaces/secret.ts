import { authenticateJobTokenOrSpaceRole, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { sanitizeSecretName } from "#utils/secretName.ts";

/**
 * Read one secret's metadata
 *
 * @tag Secrets
 * @jobToken
 * @param name Secret name.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const name = requireParam(context.var.params, "name");
    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.OWNER,
    );
    const userId = auth.type === "user" ? auth.user.id : auth.userId;

    if (!userId) {
      throw forbiddenResponse("Job is not associated with a user");
    }

    const store = { platform: context.var.platform, spaceId };
    if (!(await invoke(store, "secrets.has", { name }))) throw notFoundResponse("Secret");
    const value = await invoke(store, "secrets.value", { name });
    if (value === null) throw notFoundResponse("Secret");

    return jsonResponse({ name, value });
  }, "Failed to get secret");

/**
 * Set a secret's value
 *
 * @tag Secrets
 * @jobToken
 * @param name Secret name.
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const name = requireParam(context.var.params, "name");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );

    const body = await parseJsonBody<{
      value?: string;
      description?: string | null;
    }>(context.req.raw);

    if (typeof body.value !== "string") {
      throw badRequestResponse("value is required");
    }

    let normalized: string;
    try {
      normalized = sanitizeSecretName(name);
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
      { name: normalized, value: body.value, description },
      { userId: user.id },
    );

    return jsonResponse({ secret });
  }, "Failed to update secret");

/**
 * Delete a secret
 *
 * @tag Secrets
 * @jobToken
 * @param name Secret name.
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const name = requireParam(context.var.params, "name");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );

    const store = { platform: context.var.platform, spaceId };
    const deleted = await invoke(store, "secrets.delete", { name });
    if (!deleted) {
      throw notFoundResponse("Secret");
    }

    return successResponse();
  }, "Failed to delete secret");

/**
 * Check whether a secret exists
 *
 * @tag Secrets
 * @jobToken
 * @param name Secret name.
 */
export const HEAD: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const name = requireParam(context.var.params, "name");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );

    const store = { platform: context.var.platform, spaceId };
    const secret = await invoke(store, "secrets.get", { name });
    if (!secret) {
      throw notFoundResponse("Secret");
    }

    return new Response(null, { status: 200 });
  }, "Failed to check secret");
