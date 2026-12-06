import { verifyFeatureAccess } from "#acl/guards.ts";
import { Feature } from "#acl/permissions.ts";
import {
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { getExtensionPackage } from "#db/space/extensions.ts";
import type { Platform } from "#platform/platform.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");

    await verifyFeatureAccess(
      context.var.platform,
      spaceId,
      Feature.MANAGE_EXTENSIONS,
      user.id,
    );

    const store = await openSpaceStore(context.var.platform, spaceId);
    const pkg = await getExtensionPackage(store, extensionId);
    if (!pkg) {
      return notFoundResponse("Extension");
    }

    return new Response(pkg as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${extensionId}.zip"`,
      },
    });
  }, "Failed to download extension package");
