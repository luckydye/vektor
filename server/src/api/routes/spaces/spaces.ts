import { extractAccessToken } from "#acl/guards.ts";
import { spaceCreationRejection } from "#acl/identity.ts";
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
import { openSpaceStore } from "#db/client/store.ts";
import { validateAccessToken } from "#db/space/accessTokens.ts";
import { maxWeeklyAITokens } from "#db/space/aiConfig.ts";
import {
  createSpace,
  getSpace,
  getUserSpaceRole,
  InvalidSpaceSlugError,
  listPublicSpaces,
  listUserSpaces,
  SpaceSlugTakenError,
} from "#db/space/spaces.ts";
import { setUserPreferences } from "#db/space/userPreferences.ts";
import type { Platform } from "#platform/platform.ts";
import {
  splitPreferencesByScope,
  validateSpacePreferences,
} from "#utils/spacePreferences.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const rawToken = extractAccessToken(context.var.credentials);
    if (rawToken) {
      const spaceId = requireSpaceQuery(context);
      if (!(await isActiveSpace(context.var.platform, spaceId))) return jsonResponse([]);
      const store = await openSpaceStore(context.var.platform, spaceId);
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
        await openSpaceStore(context.var.platform, space.id),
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
