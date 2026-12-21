import { authenticateSpaceAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { listAccessibleResources } from "#acl/store.ts";
import {
  errorResponse,
  jsonResponse,
  parsePaginationParams,
  parseSearchFilters,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { searchDocuments } from "#core/search.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { scheduleStaleIndexRefresh } from "#search/indexing.ts";

/**
 * Search the documents of one space
 *
 * @tag Search
 * @paginated
 * @query q Search query.
 * @query filters JSON-encoded document property filters: `{ key, value }` matches a value, `{ key, from?, before? }` a date range.
 * @query parentId Only direct children of this document.
 * @response #/components/schemas/SearchResponse
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");

      const access = await authenticateSpaceAccess(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.VIEWER,
      );
      const userId = access.isPublic ? null : access.aclUserId;

      const query = new URL(context.req.url).searchParams.get("q") || "";
      const { limit, cursor } = parsePaginationParams(
        new URL(context.req.url).searchParams,
        {
          defaultLimit: 20,
          maxLimit: query.trim() ? 100 : 500,
        },
      );
      const filters = parseSearchFilters(
        new URL(context.req.url).searchParams.get("filters"),
      );

      const parentId = new URL(context.req.url).searchParams.get("parentId") ?? undefined;

      if (!query.trim() && filters.length === 0 && parentId === undefined) {
        return jsonResponse({ results: [], nextCursor: null, query: "", filters: [] });
      }

      const store = { platform: context.var.platform, spaceId };
      const docIds =
        access.resourceScope ??
        (userId?.startsWith("token_")
          ? await listAccessibleResources(
              store.platform,
              spaceId,
              await resolveIdentity(store.platform, userId),
              ResourceType.DOCUMENT,
            )
          : null);

      if (query.trim() && docIds?.length !== 0) {
        scheduleStaleIndexRefresh(store);
      }

      const { results, nextCursor } = await searchDocuments(store, docIds, query, {
        limit,
        cursor,
        filters,
        parentId,
      });

      return jsonResponse({
        results,
        nextCursor,
        query,
        limit,
        filters,
      });
    },
    {
      fallbackMessage: "Failed to search documents",
      onError: (error) => {
        appLogger.error("Search request failed", { error });
        return errorResponse("Failed to search documents", 500);
      },
    },
  );
