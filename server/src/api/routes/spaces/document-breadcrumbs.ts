import { authenticateDocumentAccess } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import { jsonResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { getDocumentBreadcrumbs } from "#core/documents.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * The document's ancestors, root first
 *
 * @tag Documents
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "documentId");

    await authenticateDocumentAccess(
      context.var.platform,
      context.var.credentials,
      spaceId,
      id,
      Permission.VIEWER,
      { anyGrantInSpace: true },
    );

    const store = { platform: context.var.platform, spaceId };
    const breadcrumbs = await getDocumentBreadcrumbs(store, id);
    return jsonResponse({ breadcrumbs });
  }, "Failed to get document breadcrumbs");
