import { Permission } from "#acl/permissions.ts";
import {
  jsonResponse,
  parseJsonBody,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { patchSeries } from "#series/catalog.ts";
import { SeriesInputError, seriesLimits } from "#series/limits.ts";
import { readSeriesPoints, windowMs, windowOf } from "#series/store.ts";
import {
  publicSeries,
  requireSeriesAccess,
  seriesErrorResponse,
} from "./seriesAccess.ts";

const LATEST_POINT_WINDOWS = 24;

/**
 * Read one time series, with its latest point
 *
 * @tag Series
 * @jobToken
 * @param name Series name.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const { spaceId, series } = await requireSeriesAccess(context, Permission.VIEWER);
      const to = Date.now() + seriesLimits().maxFutureMs;
      const { points } = await readSeriesPoints(
        context.var.platform,
        spaceId,
        series.name,
        {
          from: windowOf(series, to) - (LATEST_POINT_WINDOWS - 1) * windowMs(series),
          to,
          limit: 1,
          order: "desc",
        },
      );
      return jsonResponse({
        series: publicSeries(series),
        latestPoint: points[0] ?? null,
      });
    },
    { fallbackMessage: "Failed to read series", onError: seriesErrorResponse },
  );

/**
 * Change a series' retention or compaction threshold
 *
 * @tag Series
 * @jobToken
 * @body
 * @note `windowSeconds` is fixed at declaration: every stored key depends on it.
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const { spaceId, series } = await requireSeriesAccess(context, Permission.EDITOR);
      const body = await parseJsonBody<Record<string, unknown>>(context.req.raw);
      if ("windowSeconds" in body) {
        throw new SeriesInputError("windowSeconds cannot change after declaration");
      }
      const updated = await patchSeries(context.var.platform, spaceId, series.name, {
        retentionDays: body.retentionDays as number | null | undefined,
        compactAfterSegments: body.compactAfterSegments as number | undefined,
      });
      return jsonResponse({ series: publicSeries(updated) });
    },
    { fallbackMessage: "Failed to update series", onError: seriesErrorResponse },
  );

/**
 * Delete a series and every point it holds
 *
 * @tag Series
 * @jobToken
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const { spaceId, series } = await requireSeriesAccess(context, Permission.EDITOR);
      await invoke(spaceId, "series.delete", { name: series.name });
      return successResponse();
    },
    { fallbackMessage: "Failed to delete series", onError: seriesErrorResponse },
  );
