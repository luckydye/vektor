import { verifyAccess } from "#acl/guards.ts";
import { isResourceType, Permission, ResourceType } from "#acl/permissions.ts";
import {
  notFoundResponse,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { getShareLink } from "#db/space/shareLinks.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * Revoke a share link
 *
 * @tag Sharing
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const linkId = requireParam(context.var.params, "linkId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const store = await openSpaceStore(context.var.platform, spaceId);
    const link = await getShareLink(store, linkId);
    if (!link || !isResourceType(link.resourceType)) {
      throw notFoundResponse("Share link");
    }

    await invoke(
      store,
      "access.revokeShareLink",
      { linkId: link.id },
      { userId: user.id },
    );
    return successResponse({ message: "Share link revoked" });
  }, "Failed to revoke share link");
