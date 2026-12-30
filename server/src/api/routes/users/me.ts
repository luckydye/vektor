import { canCreateSpace, isInstanceAdmin, userAdminGroups } from "#acl/identity.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireUser,
  withApiErrorHandling,
  withSetCookie,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { isNoAuthMode } from "#config";
import { deleteUserAvatar } from "#db/userAvatars.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

const MAX_DISPLAY_NAME_LENGTH = 100;

export async function currentUserResponse(
  context: ApiContext,
  account: { id: string; name: string; email: string; image?: string | null },
  setCookies?: string[],
): Promise<Response> {
  let response = jsonResponse({
    id: account.id,
    name: account.name,
    email: account.email,
    image: resolveProfileImage(account),
    canCreateSpace: await canCreateSpace(context.var.services, account.id),
    adminGroups: await userAdminGroups(context.var.services.identity, account.id),
    isAdmin: await isInstanceAdmin(context.var.services.identity, account.id),
  });
  for (const cookie of setCookies ?? []) {
    response = withSetCookie(response, cookie);
  }
  return response;
}

/**
 * The caller's own profile
 *
 * @tag Users
 * @response #/components/schemas/CurrentUser
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    return currentUserResponse(context, user);
  }, "Failed to get current user");

/**
 * Update the caller's own profile
 *
 * @tag Users
 * @body
 * @response #/components/schemas/CurrentUser
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    if (isNoAuthMode()) {
      throw forbiddenResponse("Profile editing is not available in no-auth mode");
    }

    const body = await parseJsonBody<{ name?: unknown; image?: unknown }>(
      context.req.raw,
    );
    const hasName = body.name !== undefined;
    const hasImage = body.image !== undefined;

    if (!hasName && !hasImage) {
      throw badRequestResponse("At least one of name or image is required");
    }

    const patch: { name?: string; image?: string | null } = {};

    if (hasName) {
      if (typeof body.name !== "string") {
        throw badRequestResponse("name must be a string");
      }
      const trimmed = body.name.trim();
      if (!trimmed) {
        throw badRequestResponse("name must not be empty");
      }
      if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
        throw badRequestResponse(
          `name must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
        );
      }
      patch.name = trimmed;
    }

    if (hasImage) {
      if (body.image !== null) {
        throw badRequestResponse(
          "image can only be cleared with null; upload new images to /api/v1/users/me/avatar",
        );
      }
      patch.image = null;
    }

    const result = await context.var.services.identity.updateProfile(
      user.id,
      patch,
      context.var.requestHeaders,
    );
    if (!result) {
      throw notFoundResponse("User");
    }

    if (patch.image === null) {
      await deleteUserAvatar(context.var.services.authDb, user.id);
    }

    return currentUserResponse(context, result.user, result.setCookies);
  }, "Failed to update current user");
