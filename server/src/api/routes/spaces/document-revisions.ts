import { verifyAccess, verifyRevisionAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBodyOrEmpty,
  parseQueryInt,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { documentIsReadonly } from "#documents/types.ts";
import { restoreCanvasRevision } from "#realtime/canvasRooms.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { replaceLiveDocumentContent } from "#realtime/yjsRooms.ts";

/**
 * List the revisions of a document
 *
 * @tag Documents
 * @paginated
 * @response array #/components/schemas/Revision
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = requireParam(context.var.params, "documentId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.VIEWER,
    );

    await verifyRevisionAccess(context.var.platform, spaceId, documentId, user.id);

    const store = { platform: context.var.platform, spaceId };
    const revisions = await invoke(store, "revisions.list", { documentId });

    return jsonResponse({ revisions });
  }, "Failed to list revisions");

/**
 * Create a revision, or restore an earlier one
 *
 * @tag Documents
 * @body
 * @status 201
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = requireParam(context.var.params, "documentId");
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.EDITOR,
    );

    const revParam = new URL(context.req.url).searchParams.get("rev");
    if (!revParam) {
      throw badRequestResponse("Revision query parameter is required");
    }

    const rev = parseQueryInt(new URL(context.req.url).searchParams, "rev", { min: 1 });

    const body = await parseJsonBodyOrEmpty<{ message?: string }>(context.req.raw);
    const message = typeof body.message === "string" ? body.message : undefined;
    const store = { platform: context.var.platform, spaceId };
    const document = await invoke(store, "documents.get", { id: documentId });
    if (!document) throw notFoundResponse("Document");
    if (documentIsReadonly(document)) {
      throw forbiddenResponse("Cannot restore a revision of a readonly document");
    }
    const isCanvas = document.type === "canvas";
    if (isCanvas) {
      const baseKey = await invoke(store, "revisions.canvasBaseKey", { documentId, rev });
      if (!baseKey) throw notFoundResponse("Revision");
      await restoreCanvasRevision(context.var.platform, spaceId, documentId, baseKey);
    }
    const restored = await invoke(
      store,
      "revisions.restore",
      { documentId, rev, message },
      { userId: user.id },
    );
    if (!restored) {
      throw notFoundResponse("Revision");
    }

    const { revision, content } = restored;
    if (!isCanvas) {
      const written = await invoke(store, "documents.update", {
        id: documentId,
        content,
      });
      if (!written.ok) {
        throw notFoundResponse("Document");
      }
      replaceLiveDocumentContent(spaceId, documentId, written.document.type, content);
    }
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.document(documentId),
      data: { kind: "document_restored", documentId },
    });

    return jsonResponse({
      revision: {
        id: revision.id,
        documentId: revision.documentId,
        rev: revision.rev,
        checksum: revision.checksum,
        parentRev: revision.parentRev,
        message: revision.message,
        createdAt: revision.createdAt,
        createdBy: revision.createdBy,
      },
    });
  }, "Failed to restore revision");
