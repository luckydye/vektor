import { extractAccessToken } from "#acl/guards.ts";
import { spaceCreationRejection } from "#acl/identity.ts";
import {
  getUserSpaceRole,
  listPublicSpaces,
  listUserSpaces,
} from "#acl/spaceAccess.ts";
import {
  badRequestResponse,
  createdResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { requireSpaceQuery } from "#api/tokenSpace.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";

import { validateAccessToken } from "#acl/accessTokens.ts";
import { maxWeeklyAITokens } from "#integrations/aiConfig.ts";
import {
  createSpace,
  getSpace,
  InvalidSpaceSlugError,
  SpaceSlugTakenError,
} from "#core/spaces.ts";
import { setUserPreferences } from "#core/userPreferences.ts";
import type { Platform } from "#platform/platform.ts";
import {
  splitPreferencesByScope,
  validateSpacePreferences,
} from "#utils/spacePreferences.ts";

/**
 * List the spaces the caller can read
 *
 * A session lists the caller's spaces, an access token the space it names in `?space=` (checked there only), and an anonymous caller the publicly readable ones.
 *
 * @tag Spaces
 * @query space ID of the space the access token belongs to; required with a token.
 * @response array #/components/schemas/Space
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const rawToken = extractAccessToken(context.var.credentials);
    if (rawToken) {
      const spaceId = requireSpaceQuery(context);
      if (!(await isActiveSpace(context.var.platform, spaceId))) return jsonResponse([]);
      const store = { platform: context.var.platform, spaceId };
      if (!(await validateAccessToken(store, rawToken))) return jsonResponse([]);
      const space = await getSpace(context.var.platform, spaceId);
      return jsonResponse(space ? [space] : []);
    }
    const user = context.var.user;
    if (user) {
      const spaces = await listUserSpaces(context.var.platform, user.id);
      return jsonResponse(spaces);
    }
    const spaces = await listPublicSpaces(context.var.platform);
    return jsonResponse(spaces);
  }, "Failed to list spaces");

/**
 * Create a space
 *
 * @tag Spaces
 * @status 201
 * @body
 * @response #/components/schemas/CreatedSpace
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const user = requireUser(context);
      const rejection = await spaceCreationRejection(context.var.platform, user.id);
      if (rejection) throw forbiddenResponse(rejection);

      const body = await parseJsonBody(context.req.raw);
      const { name, slug, preferences } = body;

      if (!name || typeof name !== "string" || !slug || typeof slug !== "string") {
        throw badRequestResponse("Name and slug are required");
      }

      const validated = validateSpacePreferences(preferences);
      if ("error" in validated) throw badRequestResponse(validated.error);
      const requestedLimit = validated.preferences?.aiWeeklyTokenLimit;
      const maxLimit = maxWeeklyAITokens();
      if (requestedLimit && maxLimit !== null && Number(requestedLimit) > maxLimit) {
        throw badRequestResponse(`aiWeeklyTokenLimit cannot exceed ${maxLimit}`);
      }

      const { space: spacePreferences, user: userPreferences } = splitPreferencesByScope(
        validated.preferences ?? {},
      );

      const space = await createSpace(
        context.var.platform,
        user.id,
        name,
        slug,
        validated.preferences === undefined ? undefined : spacePreferences,
      );
      await setUserPreferences(
        { platform: context.var.platform, spaceId: space.id },
        user.id,
        userPreferences,
      );

      return createdResponse({
        space: {
          ...space,
          userRole: await getUserSpaceRole(context.var.platform, space, user.id),
          userPreferences,
        },
      });
    },
    {
      fallbackMessage: "Failed to create space",
      onError: (error) => {
        if (
          error instanceof InvalidSpaceSlugError ||
          error instanceof SpaceSlugTakenError
        ) {
          return badRequestResponse(error.message);
        }
        if (
          error instanceof Error &&
          error.message.includes("No hosted space database is available")
        ) {
          return errorResponse(error.message, 503);
        }
        return undefined;
      },
    },
  );
