import { authenticateSpaceAccess } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import { jsonResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { listSpaceProperties } from "#db/space/properties.ts";
import type { Platform } from "#platform/platform.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    await authenticateSpaceAccess(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );

    const store = await openSpaceStore(context.var.platform, spaceId);
    const parentId = new URL(context.req.url).searchParams.get("parentId") ?? undefined;
    const properties = await listSpaceProperties(store, { parentId });

    return jsonResponse({ properties });
  }, "Failed to list space properties");
