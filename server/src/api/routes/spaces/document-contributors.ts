import { inArray } from "drizzle-orm";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { getAuthDb } from "#db/client/db.ts";
import { many } from "#db/client/query.ts";

import { user } from "#db/schema/auth.ts";
import { listDocumentContributorIds } from "#core/auditLogs.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * The accounts that have revised this document
 *
 * @tag Documents
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const currentUser = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = requireParam(context.var.params, "documentId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      currentUser.id,
      Permission.VIEWER,
    );

    const store = { platform: context.var.platform, spaceId };
    const userIdsArray = [
      ...new Set(await listDocumentContributorIds(store, documentId)),
    ];

    if (userIdsArray.length === 0) {
      return jsonResponse({ contributors: [] });
    }

    const authDb = getAuthDb(context.var.platform);
    const contributors = await many(
      authDb
        .select({
          userId: user.id,
          name: user.name,
          image: user.image,
        })
        .from(user)
        .where(inArray(user.id, userIdsArray)),
    );

    return jsonResponse({ contributors });
  }, "Failed to list contributors");
