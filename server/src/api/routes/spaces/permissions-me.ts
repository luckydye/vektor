import { verifyAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { Feature, Permission, ResourceType } from "#acl/permissions.ts";
import { getPermission, hasFeature } from "#acl/store.ts";
import {
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

/**
 * What the caller may do in this space
 *
 * @tag Permissions
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const caller = await resolveIdentity(context.var.services.identity, user.id);
    const userGroups = caller.groups;

    const spacePermission = await getPermission(
      context.var.services.identity,
      spaceId,
      ResourceType.SPACE,
      spaceId,
      user.id,
      userGroups,
    );
    const role = spacePermission?.permission || null;

    const features: Record<string, boolean> = {};
    for (const feature of Object.values(Feature)) {
      features[feature] = await hasFeature(
        context.var.services.identity,
        spaceId,
        feature,
        caller,
      );
    }

    return jsonResponse({
      role,
      features,
      groups: userGroups,
    });
  }, "Failed to get permission summary");
