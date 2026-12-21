import { authenticateJobTokenOrSpaceRole, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { applyEditOperations, parseEditOperations } from "#documents/edit.ts";
import { documentIsReadonly } from "#documents/types.ts";
import { createCanvasRevision } from "#realtime/canvasRooms.ts";
import { transformDocumentContent } from "#realtime/yjsRooms.ts";

/**
 * Apply an edit to the document's draft
 *
 * Applies partial edit operations to a document through the collaboration
 * channel. When the document is open in an editor, the edit is applied to the
 * live Yjs doc and broadcast to connected clients, so it merges with
 * concurrent changes instead of overwriting them.
 *
 * @tag Documents
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "documentId");

    const store = { platform: context.var.platform, spaceId };
    const auth = await authenticateJobTokenOrSpaceRole(
      store.platform,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
      {
        type: ResourceType.DOCUMENT,
        id,
      },
    );
    if (auth.type === "user") {
      await verifyAccess(
        store.platform,
        spaceId,
        { type: ResourceType.DOCUMENT, id: id },
        auth.user.id,
        Permission.EDITOR,
      );
    }

    const existingDoc = await invoke(store, "documents.get", { id });
    if (!existingDoc) {
      throw notFoundResponse("Document");
    }

    if (documentIsReadonly(existingDoc)) {
      throw forbiddenResponse("Cannot edit readonly document");
    }

    if (existingDoc.type === "canvas" && auth.type === "job") {
      throw badRequestResponse(
        "Canvas documents can only be edited with the edit_canvas tool.",
      );
    }

    const body = await parseJsonBody<{ operations?: unknown }>(context.req.raw);

    let result: Awaited<ReturnType<typeof transformDocumentContent>>;
    try {
      const operations = parseEditOperations(body.operations);
      result = await transformDocumentContent(
        context.var.platform,
        spaceId,
        id,
        (content) => applyEditOperations(content, operations),
        operations,
      );
    } catch (error) {
      throw badRequestResponse(error instanceof Error ? error.message : "Invalid edit");
    }

    if (!result) {
      throw notFoundResponse("Document");
    }

    const written = await invoke(store, "documents.update", {
      id,
      content: result.content,
    });
    if (!written.ok) {
      throw notFoundResponse("Document");
    }

    const userId = auth.type === "user" ? auth.user.id : auth.userId;
    if (!userId) return jsonResponse({ document: written.document, live: result.live });
    if (existingDoc.type === "canvas") {
      await createCanvasRevision(store.platform, spaceId, id, userId, {
        kind: "save",
        message: "Document edited",
      });
    } else {
      await invoke(
        store,
        "revisions.create",
        {
          documentId: id,
          content: result.content,
          options: {
            message: "Document edited",
          },
        },
        { userId },
      );
    }
    const document = await invoke(store, "documents.get", { id });
    if (!document) {
      throw notFoundResponse("Document");
    }
    return jsonResponse({ document, live: result.live });
  }, "Failed to edit document");
