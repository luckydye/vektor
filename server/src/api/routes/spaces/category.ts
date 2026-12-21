import {
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  tryAuthenticateRequest,
  verifyAccess,
} from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { parseCoreError } from "#core/errors.ts";
import { parseCategoryDocumentListing } from "#documents/categorySort.ts";
import type { Platform } from "#platform/platform.ts";
import { isCategoryColor } from "#utils/color.ts";

async function verifyCategoryRead(
  platform: Platform,
  context: Parameters<ApiRouteHandler>[0],
  spaceId: string,
  id: string,
) {
  if (context.req.raw.headers.get("X-Job-Token")) {
    await authenticateSpaceAccess(
      platform,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );
    return;
  }

  const auth = await tryAuthenticateRequest(platform, context.var.credentials, spaceId);
  if (auth?.type === "user") {
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.CATEGORY, id: id },
      auth.user.id,
      Permission.VIEWER,
    );
    return;
  }
  if (auth?.type === "token") {
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.CATEGORY, id: id },
      auth.token.tokenId,
      Permission.VIEWER,
    );
    return;
  }

  await verifyAccess(
    platform,
    spaceId,
    { type: ResourceType.CATEGORY, id: id },
    null,
    Permission.VIEWER,
  );
}

/**
 * Read one category
 *
 * @tag Categories
 * @jobToken
 * @param id Category id or slug.
 * @response #/components/schemas/Category
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "id");
    await verifyCategoryRead(context.var.platform, context, spaceId, id);

    const store = { platform: context.var.platform, spaceId };
    const categoryData = await invoke(store, "categories.get", { id });
    if (!categoryData) {
      throw notFoundResponse("Category");
    }

    return jsonResponse({ category: categoryData });
  }, "Failed to get category");

/**
 * Update a category
 *
 * @tag Categories
 * @jobToken
 * @param id Category id or slug.
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const id = requireParam(context.var.params, "id");
      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
        {
          type: ResourceType.CATEGORY,
          id,
        },
      );

      const body = (await parseJsonBody(context.req.raw)) as Record<string, unknown>;
      const name = typeof body.name === "string" ? body.name : undefined;
      const slug = typeof body.slug === "string" ? body.slug : undefined;
      const description =
        typeof body.description === "string" ? body.description : undefined;
      const color = typeof body.color === "string" ? body.color : undefined;
      const icon = typeof body.icon === "string" ? body.icon : undefined;

      if (!name || !slug) {
        throw badRequestResponse("Name and slug are required");
      }

      if (color && !isCategoryColor(color)) {
        throw badRequestResponse(
          'color must be a hex color, e.g. #4ecdc4, or "transparent"',
        );
      }

      const listing = parseCategoryDocumentListing(body);
      if ("error" in listing) throw badRequestResponse(listing.error);

      const store = { platform: context.var.platform, spaceId };
      const categoryData = await invoke(store, "categories.update", {
        id,
        name,
        slug,
        description,
        color,
        icon,
        ...listing,
      });

      if (!categoryData) {
        throw notFoundResponse("Category");
      }

      return jsonResponse({ category: categoryData });
    },
    {
      fallbackMessage: "Failed to update category",
      onError: (error) => {
        const { kind, message } = parseCoreError(error);
        return kind === "conflict" ? badRequestResponse(message) : undefined;
      },
    },
  );

/**
 * Delete a category
 *
 * @tag Categories
 * @jobToken
 * @param id Category id or slug.
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "id");
    await authenticateJobTokenOrSpaceRole(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
      {
        type: ResourceType.CATEGORY,
        id,
      },
    );

    const store = { platform: context.var.platform, spaceId };
    await invoke(store, "categories.delete", { id });
    return successResponse();
  }, "Failed to delete category");
