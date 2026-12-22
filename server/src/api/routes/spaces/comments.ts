import { inArray } from "drizzle-orm";
import { currentAttribution } from "#acl/attribution.ts";
import {
  authenticateDocumentAccess,
  canAccess,
  verifyAccess,
  verifyFeatureAccess,
} from "#acl/guards.ts";
import { Feature, Permission, ResourceType } from "#acl/permissions.ts";
import {
  canvasCommentReplyPending,
  logCanvasCommentReplyFailure,
  prepareCanvasCommentReply,
  queueCanvasCommentReply,
  replyToCanvasComment,
  stopCanvasCommentReply,
} from "#agent/chat/commentReplies.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import {
  CANVAS_COMMENT_ASSISTANT,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import { invoke } from "#core/client.ts";
import { getAuthDb } from "#db/client/db.ts";
import { many } from "#db/client/query.ts";
import { user as userTable } from "#db/schema/auth.ts";
import { enqueueCommentCreatedEmails } from "#notifications/enqueue.ts";
import { appLogger } from "#observability/logger.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

/**
 * List comments on a resource
 *
 * @tag Comments
 * @query documentId! Document whose comments to list.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const documentId = new URL(context.req.url).searchParams.get("documentId");

    if (!documentId) {
      throw badRequestResponse("documentId is required");
    }

    await authenticateDocumentAccess(
      context.var.platform,
      context.var.credentials,
      spaceId,
      documentId,
      Permission.VIEWER,
    );

    const store = { platform: context.var.platform, spaceId };
    const comments = await invoke(store, "comments.list", {
      resourceType: ResourceType.DOCUMENT,
      resourceId: documentId,
    });

    const authDb = getAuthDb(context.var.platform);
    const userIds = [...new Set(comments.map((c) => c.createdBy))];
    const users = await many(
      authDb
        .select({ id: userTable.id, name: userTable.name, image: userTable.image })
        .from(userTable)
        .where(inArray(userTable.id, userIds)),
    );

    const userMap = new Map(users.map((u) => [u.id, u]));

    const enrichedComments = comments.map((comment) => {
      const anchor = parseCanvasCommentReference(comment.reference);
      const replying = anchor
        ? canvasCommentReplyPending(documentId, anchor.selector)
        : false;
      if (comment.createdBy === CANVAS_COMMENT_ASSISTANT) {
        return {
          ...comment,
          ...(replying ? { replying: true } : {}),
          createdByUser: {
            id: CANVAS_COMMENT_ASSISTANT,
            name: "Assistant",
            image: null,
          },
        };
      }
      const commentUser = userMap.get(comment.createdBy);
      return {
        ...comment,
        ...(replying ? { replying: true } : {}),
        createdByUser: commentUser
          ? {
              id: commentUser.id,
              name: commentUser.name,
              image: commentUser.image,
            }
          : null,
      };
    });

    return jsonResponse({ comments: enrichedComments });
  }, "Failed to list comments");

/**
 * Create a comment
 *
 * @tag Comments
 * @body
 * @status 201
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    const body = await parseJsonBody(context.req.raw);
    const { content, parentId, type, reference, documentId } = body;

    if (!documentId || typeof documentId !== "string") {
      throw badRequestResponse("documentId is required");
    }

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.VIEWER,
    );

    await verifyFeatureAccess(
      context.var.platform,
      spaceId,
      Feature.COMMENT,
      user.id,
      documentId,
    );

    if (!content || typeof content !== "string") {
      throw badRequestResponse("Content is required");
    }

    if (parentId && typeof parentId !== "string") {
      throw badRequestResponse("Parent ID must be a string");
    }

    if (reference !== undefined && reference !== null && typeof reference !== "string") {
      throw badRequestResponse("Reference must be a string");
    }

    if (!parentId && (!reference || typeof reference !== "string" || !reference.trim())) {
      throw badRequestResponse("Reference is required for top-level comments");
    }

    const store = { platform: context.var.platform, spaceId };
    const anchor = parseCanvasCommentReference(
      typeof reference === "string" ? reference : null,
    );
    let reply: Awaited<ReturnType<typeof prepareCanvasCommentReply>> = null;
    let storedReference = typeof reference === "string" ? reference : undefined;
    if (anchor) {
      const document = await invoke(store, "documents.get", { id: documentId });
      if (document?.type === "canvas") {
        try {
          reply = await prepareCanvasCommentReply({
            platform: context.var.platform,
            credentials: context.var.credentials,
            spaceId,
            documentId,
            anchor,
            userId: user.id,
          });
          if (reply) storedReference = reply.reference;
        } catch (error) {
          logCanvasCommentReplyFailure(error, spaceId, documentId);
        }
      }
    }

    const comment = await invoke(
      store,
      "comments.create",
      {
        resourceType: ResourceType.DOCUMENT,
        resourceId: documentId,
        content,
        parentId: typeof parentId === "string" ? parentId : null,
        type: typeof type === "string" ? type : undefined,
        reference: storedReference,
      },
      { userId: user.id },
    );

    await invoke(
      store,
      "audit.create",
      {
        docId: documentId,
        event: "comment",
        detailsJson: JSON.stringify({
          message: "Comment created",
          commentId: comment.id,
          parentId: comment.parentId,
          reference: comment.reference,
        }),
      },
      { userId: user.id, attribution: currentAttribution() ?? undefined },
    );

    try {
      await enqueueCommentCreatedEmails(context.var.platform, {
        spaceId,
        documentId,
        commentId: comment.id,
        commentContent: comment.content,
        commentReference: comment.reference,
        commentParentId: comment.parentId,
        actorId: user.id,
      });
    } catch (error) {
      appLogger.error("Failed to enqueue comment emails", {
        error,
        spaceId,
        documentId,
        commentId: comment.id,
      });
    }

    sendSyncEvent(spaceId, {
      topic: realtimeTopics.documentComments(documentId),
      data: {
        kind: "comment_created",
        commentId: comment.id,
        documentId,
        parentId: comment.parentId,
        reference: comment.reference ?? null,
      },
    });

    if (reply) {
      const prepared = reply;
      const sendActivity = (state: "started" | "finished") => {
        sendSyncEvent(spaceId, {
          topic: realtimeTopics.documentComments(documentId),
          data: {
            kind: "comment_ai",
            documentId,
            selector: prepared.anchor.selector,
            state,
          },
        });
      };
      sendActivity("started");
      void queueCanvasCommentReply(`${documentId}:${prepared.anchor.selector}`, () =>
        replyToCanvasComment({
          platform: context.var.platform,
          spaceId,
          documentId,
          reference: prepared.reference,
          anchor: prepared.anchor,
          source: prepared.source,
          comment,
          userId: user.id,
          jobToken: prepared.jobToken,
        }),
      )
        .catch((error) => logCanvasCommentReplyFailure(error, spaceId, documentId))
        .finally(() => sendActivity("finished"));
    }

    return jsonResponse({ comment });
  }, "Failed to create comment");

/**
 * Update a comment
 *
 * @tag Comments
 * @body
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    const body = await parseJsonBody(context.req.raw);
    const { commentIds, reference, archived, documentId } = body;

    if (!documentId || typeof documentId !== "string") {
      throw badRequestResponse("documentId is required");
    }

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.VIEWER,
    );
    await verifyFeatureAccess(
      context.var.platform,
      spaceId,
      Feature.COMMENT,
      user.id,
      documentId,
    );

    if (
      !Array.isArray(commentIds) ||
      commentIds.length === 0 ||
      !commentIds.every((id) => typeof id === "string")
    ) {
      throw badRequestResponse("Comment IDs are required");
    }

    const store = { platform: context.var.platform, spaceId };
    const comments = await invoke(store, "comments.list", {
      resourceType: ResourceType.DOCUMENT,
      resourceId: documentId,
    });
    const commentsById = new Map(comments.map((comment) => [comment.id, comment]));
    const validIds = [...new Set(commentIds)];
    const requestedComments = validIds.map((id) => {
      const comment = commentsById.get(id);
      if (!comment) throw notFoundResponse("Comment");
      return comment;
    });

    const canModerate = await canAccess(
      store.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.EDITOR,
    );
    if (
      !canModerate &&
      requestedComments.some((comment) => comment.createdBy !== user.id)
    ) {
      throw forbiddenResponse("You can only update your own comments");
    }

    if (archived === true) {
      await invoke(store, "comments.archiveMany", { ids: validIds });

      const selectors = new Set<string>();
      for (const comment of requestedComments) {
        const anchor = parseCanvasCommentReference(comment.reference);
        if (anchor?.selector) selectors.add(anchor.selector);
      }
      for (const selector of selectors) {
        stopCanvasCommentReply(spaceId, documentId, selector);
      }

      sendSyncEvent(spaceId, {
        topic: realtimeTopics.documentComments(documentId),
        data: { kind: "comment_deleted", commentIds: validIds, documentId },
      });
    } else {
      if (!reference || typeof reference !== "string" || !reference.trim()) {
        throw badRequestResponse("Reference is required");
      }

      await invoke(store, "comments.updateReferences", { ids: validIds, reference });

      sendSyncEvent(spaceId, {
        topic: realtimeTopics.documentComments(documentId),
        data: { kind: "comment_updated", commentIds: validIds, documentId, reference },
      });
    }

    return jsonResponse({ success: true });
  }, "Failed to update comments");

/**
 * Delete a comment
 *
 * @tag Comments
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    const body = await parseJsonBody(context.req.raw);
    const { commentId, documentId } = body;

    if (!documentId || typeof documentId !== "string") {
      throw badRequestResponse("documentId is required");
    }

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      user.id,
      Permission.VIEWER,
    );
    await verifyFeatureAccess(
      context.var.platform,
      spaceId,
      Feature.COMMENT,
      user.id,
      documentId,
    );

    if (!commentId || typeof commentId !== "string") {
      throw badRequestResponse("Comment ID is required");
    }

    const store = { platform: context.var.platform, spaceId };
    const comment = await invoke(store, "comments.get", {
      id: commentId,
      resourceType: ResourceType.DOCUMENT,
      resourceId: documentId,
    });
    if (!comment) {
      throw notFoundResponse("Comment");
    }

    if (comment.createdBy !== user.id) {
      throw forbiddenResponse("You can only delete your own comments");
    }

    await invoke(store, "comments.archive", { id: commentId });

    const anchor = parseCanvasCommentReference(comment.reference);
    if (anchor?.selector) {
      stopCanvasCommentReply(spaceId, documentId, anchor.selector);
    }

    sendSyncEvent(spaceId, {
      topic: realtimeTopics.documentComments(documentId),
      data: {
        kind: "comment_deleted",
        commentId,
        documentId,
        parentId: comment.parentId,
        reference: comment.reference ?? null,
      },
    });

    return jsonResponse({ success: true });
  }, "Failed to delete comment");
