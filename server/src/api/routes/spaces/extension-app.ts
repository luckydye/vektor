import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  jsonResponse,
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { readAppBundle } from "#extensions/app/bundle.ts";
import { getExtension, getExtensionPackage } from "#extensions/store.ts";

/**
 * Read an installed app's code
 *
 * GET /api/v1/spaces/:spaceId/extensions/:extensionId/app
 * The modules, styles and permissions the client runs in the app's sandboxed frame.
 *
 * @tag Extensions
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.EXTENSION, id: extensionId },
      user.id,
      Permission.VIEWER,
    );

    const store = { platform: context.var.platform, spaceId };
    const extension = await getExtension(store, extensionId);
    const stored = extension && (await getExtensionPackage(store, extensionId));
    const bundle = stored && readAppBundle(stored);
    return bundle ? jsonResponse(bundle) : notFoundResponse("App");
  }, "Failed to read app");
