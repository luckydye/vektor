import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { declareSeries, listSeries, type SeriesKind } from "#series/catalog.ts";
import {
  authenticateSeriesRole,
  publicSeries,
  seriesErrorResponse,
} from "./seriesAccess.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const aclUserId = await authenticateSeriesRole(
      context,
      spaceId,
      Permission.VIEWER,
      null,
    );
    const rows = await listSeries(await openSpaceStore(context.var.platform, spaceId));
    const documentIds = rows.flatMap((row) => (row.documentId ? [row.documentId] : []));
    const readable = aclUserId
      ? await filterReadableResources(
          context.var.platform,
          spaceId,
          ResourceType.DOCUMENT,
          documentIds,
          {
            userId: aclUserId,
            userGroups: (await resolveIdentity(context.var.platform, aclUserId)).groups,
          },
        )
      : new Set(documentIds);
    return jsonResponse({
      series: rows
        .filter((row) => !row.documentId || readable.has(row.documentId))
        .map(publicSeries),
    });
  }, "Failed to list series");

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const body = await parseJsonBody<{
        name?: unknown;
        kind?: unknown;
        documentId?: unknown;
        windowSeconds?: number;
        retentionDays?: number | null;
        compactAfterSegments?: number;
      }>(context.req.raw);
      if (typeof body.name !== "string" || typeof body.kind !== "string") {
        return badRequestResponse("name and kind are required");
      }
      if (body.documentId !== undefined && typeof body.documentId !== "string") {
        return badRequestResponse("documentId must be a string");
      }
      const documentId = body.documentId ?? null;
      const aclUserId = await authenticateSeriesRole(
        context,
        spaceId,
        Permission.EDITOR,
        documentId,
      );
      const { series, created } = await declareSeries(
        await openSpaceStore(context.var.platform, spaceId),
        {
          name: body.name,
          kind: body.kind as SeriesKind,
          documentId,
          windowSeconds: body.windowSeconds,
          retentionDays: body.retentionDays,
          compactAfterSegments: body.compactAfterSegments,
          createdBy: aclUserId ?? "system",
        },
      );
      return jsonResponse({ series: publicSeries(series) }, created ? 201 : 200);
    },
    { fallbackMessage: "Failed to declare series", onError: seriesErrorResponse },
  );
