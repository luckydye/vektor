import {
  errorResponse,
  jsonResponse,
  parseSearchFilters,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { appLogger } from "#observability/logger.ts";
import { searchOtherSpaces } from "#search/crossSpace.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const searchParams = new URL(context.req.url).searchParams;
      const query = searchParams.get("q") || "";
      const filters = parseSearchFilters(searchParams.get("filters"));

      const user = context.var.user;
      if (!user || !query.trim()) {
        return jsonResponse({ results: [], query });
      }

      return jsonResponse({
        results: await searchOtherSpaces(context.var.platform, user.id, query, {
          excludeSpaceId: searchParams.get("excludeSpaceId") ?? undefined,
          filters,
        }),
        query,
      });
    },
    {
      fallbackMessage: "Failed to search spaces",
      onError: (error) => {
        appLogger.error("Cross-space search request failed", { error });
        return errorResponse("Failed to search spaces", 500);
      },
    },
  );
