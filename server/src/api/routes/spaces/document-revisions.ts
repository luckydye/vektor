import { verifyAccess, verifyRevisionAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBodyOrEmpty,
  parseQueryInt,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { getDocument, updateDocument } from "#core/documents.ts";
import {
  getCanvasRevisionBaseKey,
  listRevisionMetadata,
  restoreRevision,
} from "#core/revisions.ts";
import type { Platform } from "#platform/platform.ts";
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
    const revisions = await listRevisionMetadata(store, documentId);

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
    const isCanvas = (await getDocument(store, documentId))?.type === "canvas";
    if (isCanvas) {
      const baseKey = await getCanvasRevisionBaseKey(store, documentId, rev);
      if (!baseKey) throw notFoundResponse("Revision");
      await restoreCanvasRevision(context.var.platform, spaceId, documentId, baseKey);
    }
    const restored = await restoreRevision(store, documentId, rev, user.id, message);
    if (!restored) {
      throw notFoundResponse("Revision");
    }

    const { revision, content } = restored;
    if (!isCanvas) {
      const written = await updateDocument(store, documentId, content);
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
