import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

/**
 * The accounts that have revised this document
 *
 * @tag Documents
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const currentUser = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = requireParam(context.var.params, "documentId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      currentUser.id,
      Permission.VIEWER,
    );

    const store = { platform: context.var.platform, spaceId };
    const userIdsArray = [
      ...new Set(await invoke(store, "audit.contributorIds", { documentId })),
    ];

    const users = await context.var.platform.identity.users.getMany(userIdsArray);
    const contributors = users.map(({ id, name, image }) => ({
      userId: id,
      name,
      image,
    }));

    return jsonResponse({ contributors });
  }, "Failed to list contributors");
