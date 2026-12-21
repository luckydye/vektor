import { authenticateDocumentAccess } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { parseCoreError } from "#core/errors.ts";
import { canonicalPropertyKey } from "#documents/properties.ts";

/**
 * Rename a database column, on every row and in the database's `_schema`
 *
 * @tag Documents
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const id = requireParam(context.var.params, "documentId");
      const { aclUserId } = await authenticateDocumentAccess(
        context.var.platform,
        context.var.credentials,
        spaceId,
        id,
        Permission.EDITOR,
      );

      const store = { platform: context.var.platform, spaceId };
      const database = await invoke(store, "documents.get", { id });
      if (database?.type !== "database") throw notFoundResponse("Database");

      const { from, to } = await parseJsonBody<{ from?: unknown; to?: unknown }>(
        context.req.raw,
      );
      if (typeof from !== "string" || typeof to !== "string" || !to.trim()) {
        throw badRequestResponse("Both `from` and a non-empty `to` are required");
      }
      const toKey = canonicalPropertyKey(to);
      if (toKey === "title" || toKey.startsWith("_")) {
        throw badRequestResponse(`"${to.trim()}" cannot be used as a column name`);
      }

      const schema = await invoke(
        store,
        "properties.renameColumn",
        { databaseId: id, from, to: to.trim() },
        { userId: aclUserId ?? undefined },
      );
      return jsonResponse({ schema });
    },
    {
      fallbackMessage: "Failed to rename column",
      onError(error) {
        const { kind, message } = parseCoreError(error);
        return kind === "conflict" ? errorResponse(message, 409) : undefined;
      },
    },
  );
