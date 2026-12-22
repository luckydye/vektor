import { listAccessTokens } from "#acl/accessTokens.ts";
import { requireSpace, verifyAccess, verifyFeatureAccess } from "#acl/guards.ts";
import { Feature, Permission, ResourceType } from "#acl/permissions.ts";
import {
  jsonResponse,
  parsePaginationParams,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

/**
 * List the space's audit log
 *
 * @tag Spaces
 * @paginated
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = new URL(context.req.url).searchParams.get("documentId");

    await requireSpace(context.var.services.authDb, spaceId);

    const document = documentId
      ? await invoke(spaceId, "documents.get", { id: documentId })
      : null;

    if (documentId && document) {
      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.DOCUMENT, id: documentId },
        user.id,
        Permission.VIEWER,
      );
    } else {
      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.VIEWER,
      );
    }

    await verifyFeatureAccess(
      context.var.services.identity,
      spaceId,
      Feature.VIEW_AUDIT,
      user.id,
    );

    const { limit, cursor } = parsePaginationParams(
      new URL(context.req.url).searchParams,
    );

    const { logs, nextCursor } = documentId
      ? await invoke(spaceId, "audit.document", { documentId, limit, cursor })
      : await invoke(spaceId, "audit.list", { limit, cursor });

    const tokens = new Map(
      (await listAccessTokens(spaceId)).map((token) => [token.id, token]),
    );

    const auditLogs = logs.map((log) => {
      const token = log.userId ? tokens.get(log.userId) : undefined;
      return {
        ...log,
        details: log.details && JSON.parse(log.details),
        attribution: log.attribution && JSON.parse(log.attribution),
        credential: token ? { name: token.name, createdBy: token.createdBy } : null,
      };
    });

    return jsonResponse({ auditLogs, limit, nextCursor });
  }, "Failed to list space audit logs");
