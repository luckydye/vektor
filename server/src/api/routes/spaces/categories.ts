import { authenticateJobTokenOrSpaceRole, authenticateSpaceAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  createdResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import { parseCategoryDocumentListing } from "#documents/categorySort.ts";
import type { Platform } from "#platform/platform.ts";
import { isCategoryColor } from "#utils/color.ts";

async function visibleCategoryIds(
  platform: Platform,
  context: Parameters<ApiRouteHandler>[0],
  spaceId: string,
) {
  const access = await authenticateSpaceAccess(
    platform,
    context.var.credentials,
    spaceId,
    Permission.VIEWER,
    {
      allowResourceGrants: true,
      scopeType: ResourceType.CATEGORY,
    },
  );
  return access.resourceScope ? new Set(access.resourceScope) : null;
}

/**
 * List the categories of a space
 *
 * @tag Categories
 * @jobToken
 * @response array #/components/schemas/Category
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    if (!(await isActiveSpace(context.var.platform, spaceId))) {
      return new Response("Space not found", {
        status: 404,
        statusText: "Space not found",
      });
    }

    const visibleIds = await visibleCategoryIds(context.var.platform, context, spaceId);

    const store = { platform: context.var.platform, spaceId };
    const categories = await invoke(store, "categories.list");
    const visibleCategories = visibleIds
      ? categories.filter((category) => visibleIds.has(category.id))
      : categories;

    return jsonResponse({
      categories: visibleCategories,
      hasHiddenCategories: visibleCategories.length < categories.length,
    });
  }, "Failed to list categories");

/**
 * Create a category
 *
 * @tag Categories
 * @jobToken
 * @body
 * @status 201
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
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
      const categoryData = await invoke(store, "categories.create", {
        name,
        slug,
        description,
        color,
        icon,
        ...listing,
      });
      return createdResponse({ category: categoryData });
    },
    {
      fallbackMessage: "Failed to create category",
      onError: (error) => {
        const { kind, message } = parseCoreError(error);
        return kind === "conflict" ? badRequestResponse(message) : undefined;
      },
    },
  );

/**
 * Reorder the categories of a space
 *
 * @tag Categories
 * @jobToken
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    await authenticateJobTokenOrSpaceRole(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
    );

    const body = await parseJsonBody(context.req.raw);
    const { categoryIds } = body;

    if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
      throw badRequestResponse("categoryIds array is required");
    }

    const store = { platform: context.var.platform, spaceId };
    await invoke(store, "categories.reorder", { categoryIds });
    return jsonResponse({ success: true });
  }, "Failed to reorder categories");
