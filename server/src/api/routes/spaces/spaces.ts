import { validateAccessToken } from "#acl/accessTokens.ts";
import { extractAccessToken } from "#acl/guards.ts";
import { spaceCreationRejection } from "#acl/identity.ts";
import { getUserSpaceRole, listPublicSpaces, listUserSpaces } from "#acl/spaceAccess.ts";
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
import { invoke } from "#core/client.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";
import { quotaPreferenceCapError, resolveNewSpaceQuotas } from "#quota/resolver.ts";
import {
  createSpace,
  getSpace,
  InvalidSpaceSlugError,
  SpaceSlugTakenError,
} from "#spaces/spaces.ts";
import { spaceSlugOfHost } from "#utils/spaceAddress.ts";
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
    const hostSlug = spaceSlugOfHost(new URL(context.req.url).host);
    const rawToken = extractAccessToken(context.var.credentials);
    if (rawToken) {
      const spaceId = requireSpaceQuery(context);
      if (!(await isActiveSpace(context.var.services.authDb, spaceId)))
        return jsonResponse([]);
      if (!(await validateAccessToken(context.var.services, spaceId, rawToken)))
        return jsonResponse([]);
      const space = await getSpace(context.var.services, spaceId);
      return jsonResponse(space && (!hostSlug || space.slug === hostSlug) ? [space] : []);
    }
    const user = context.var.user;
    if (user) {
      const spaces = (await listUserSpaces(context.var.services, user.id)).filter(
        (space) => !hostSlug || space.slug === hostSlug,
      );
      return jsonResponse(spaces);
    }
    const spaces = (await listPublicSpaces(context.var.services)).filter(
      (space) => !hostSlug || space.slug === hostSlug,
    );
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
      const rejection = await spaceCreationRejection(context.var.services, user.id);
      if (rejection) throw forbiddenResponse(rejection);

      const body = await parseJsonBody(context.req.raw);
      const { name, slug, preferences } = body;

      if (!name || typeof name !== "string" || !slug || typeof slug !== "string") {
        throw badRequestResponse("Name and slug are required");
      }

      const validated = validateSpacePreferences(preferences);
      if ("error" in validated) throw badRequestResponse(validated.error);
      const { space: spacePreferences, user: userPreferences } = splitPreferencesByScope(
        validated.preferences ?? {},
      );

      if (Object.keys(spacePreferences).some((key) => key.startsWith("quota:"))) {
        const { resolutions } = await resolveNewSpaceQuotas(context.var.services, {
          spaceId: "",
          createdBy: user.id,
          preferences: {},
        });
        const capError = quotaPreferenceCapError(resolutions, spacePreferences);
        if (capError) throw badRequestResponse(capError);
      }

      const space = await createSpace(
        context.var.services,
        user.id,
        name,
        slug,
        validated.preferences === undefined ? undefined : spacePreferences,
      );
      await invoke(
        space.id,
        "preferences.setUser",
        { userId: user.id, preferences: userPreferences },
        { userId: user.id },
      );

      return createdResponse({
        space: {
          ...space,
          userRole: await getUserSpaceRole(context.var.services, space, user.id),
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
