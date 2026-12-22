import { verifyFeatureAccess } from "#acl/guards.ts";
import { Feature } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { serializeExtension, serializeExtensionVersion } from "#extensions/serialize.ts";

async function authorize(context: ApiContext) {
  const user = requireUser(context);
  const spaceId = requireParam(context.var.params, "spaceId");
  const extensionId = requireParam(context.var.params, "extensionId");
  await verifyFeatureAccess(
    context.var.platform,
    spaceId,
    Feature.MANAGE_EXTENSIONS,
    user.id,
  );
  return { store: { platform: context.var.platform, spaceId }, extensionId };
}

/**
 * List an extension's earlier versions
 *
 * GET /api/v1/spaces/:spaceId/extensions/:extensionId/versions
 * The packages that updates replaced, newest first. The last ten are kept.
 *
 * @tag Extensions
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { store, extensionId } = await authorize(context);
    const versions = await invoke(store, "extensions.versions", { id: extensionId });
    return jsonResponse({ versions: versions.map(serializeExtensionVersion) });
  }, "Failed to list extension versions");

/**
 * Restore an earlier version of an extension
 *
 * POST /api/v1/spaces/:spaceId/extensions/:extensionId/versions
 * Installs the version named by `versionId`; the one it displaces stays restorable.
 *
 * @tag Extensions
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { store, extensionId } = await authorize(context);
    const { versionId } = await parseJsonBody<{ versionId?: unknown }>(context.req.raw);
    if (typeof versionId !== "number" || !Number.isSafeInteger(versionId)) {
      return badRequestResponse("versionId must be an integer");
    }
    const restored = await invoke(store, "extensions.restoreVersion", {
      id: extensionId,
      versionId,
    });
    return restored
      ? jsonResponse(serializeExtension(restored))
      : notFoundResponse("Extension version");
  }, "Failed to restore extension version");
