import { authenticateJobTokenOrSpaceRole, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { getUserSpaceRole } from "#acl/spaceAccess.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { maxWeeklyAITokens } from "#integrations/aiConfig.ts";
import {
  deleteSpace,
  getSpace,
  InvalidSpaceSlugError,
  SpacePurgeFailedError,
  SpaceSlugTakenError,
  updateSpace,
} from "#spaces/spaces.ts";
import {
  requiredPreferenceWriteRole,
  splitPreferencesByScope,
  validateSpacePreferences,
} from "#utils/spacePreferences.ts";

/**
 * Read one space
 *
 * @tag Spaces
 * @jobToken
 * @response #/components/schemas/Space
 * @note A job gets the space without `userRole` and `userPreferences`.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    if (context.var.credentials.jobToken) {
      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.VIEWER,
      );
      return jsonResponse(await getSpace(context.var.platform, spaceId));
    }
    const user = requireUser(context);
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId, anyGrantInSpace: true },
      user.id,
      Permission.VIEWER,
    );
    const space = await getSpace(context.var.platform, spaceId);
    if (!space) return jsonResponse(space);
    return jsonResponse({
      ...space,
      userRole: await getUserSpaceRole(context.var.platform, space, user.id),
      userPreferences: await invoke(
        { platform: context.var.platform, spaceId },
        "preferences.user",
        { userId: user.id },
      ),
    });
  }, "Failed to get space");

/**
 * Update a space
 *
 * @tag Spaces
 * @body
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const user = requireUser(context);
      const spaceId = requireParam(context.var.params, "spaceId");

      const body = await parseJsonBody(context.req.raw);
      const { name, slug, preferences } = body;

      const hasName = typeof name === "string";
      const hasSlug = typeof slug === "string";
      const hasPreferences = preferences !== undefined;
      const updatesMetadata = hasName || hasSlug;

      if (!updatesMetadata && !hasPreferences) {
        throw badRequestResponse(
          "At least one of name, slug, or preferences is required",
        );
      }

      if (hasName && !name.trim()) {
        throw badRequestResponse("name must be a non-empty string");
      }

      if (hasSlug && !slug.trim()) {
        throw badRequestResponse("slug must be a non-empty string");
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

      await verifyAccess(
        context.var.platform,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        updatesMetadata
          ? Permission.OWNER
          : requiredPreferenceWriteRole(validated.preferences),
      );

      const space = await getSpace(context.var.platform, spaceId);
      if (!space) {
        throw badRequestResponse("Space not found");
      }
      const store = { platform: context.var.platform, spaceId };

      const writesSpace = updatesMetadata || Object.keys(spacePreferences).length > 0;
      const updated = writesSpace
        ? await updateSpace(
            store,
            hasName ? name : space.name,
            hasSlug ? slug : space.slug,
            spacePreferences,
          )
        : space;

      if (!updated) {
        throw badRequestResponse("Space not found");
      }

      await invoke(
        store,
        "preferences.setUser",
        { userId: user.id, preferences: userPreferences },
        { userId: user.id },
      );

      return jsonResponse({
        ...updated,
        userRole: await getUserSpaceRole(store.platform, updated, user.id),
        userPreferences: await invoke(store, "preferences.user", { userId: user.id }),
      });
    },
    {
      fallbackMessage: "Failed to update space",
      onError: (error) => {
        if (
          error instanceof InvalidSpaceSlugError ||
          error instanceof SpaceSlugTakenError
        ) {
          return badRequestResponse(error.message);
        }
        return undefined;
      },
    },
  );

/**
 * Delete a space and everything in it
 *
 * @tag Spaces
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const user = requireUser(context);
      const spaceId = requireParam(context.var.params, "spaceId");
      await verifyAccess(
        context.var.platform,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.OWNER,
      );
      const purge = new URL(context.req.url).searchParams.get("purge");
      await deleteSpace(context.var.platform, spaceId, {
        purge: purge === "1" || purge === "true",
      });
      return successResponse();
    },
    {
      fallbackMessage: "Failed to delete space",
      onError: (error) =>
        error instanceof SpacePurgeFailedError
          ? errorResponse(error.message, 500)
          : undefined,
    },
  );
