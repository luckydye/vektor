import { canCreateSpace, isInstanceAdmin, userAdminGroups } from "#acl/identity.ts";
import { jsonResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

/**
 * The caller's own profile
 *
 * @tag Users
 * @response #/components/schemas/CurrentUser
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    return jsonResponse({
      id: user.id,
      name: user.name,
      email: user.email,
      image: resolveProfileImage(user),
      canCreateSpace: await canCreateSpace(context.var.services, user.id),
      adminGroups: await userAdminGroups(context.var.services.identity, user.id),
      isAdmin: await isInstanceAdmin(context.var.services.identity, user.id),
    });
  }, "Failed to get current user");
