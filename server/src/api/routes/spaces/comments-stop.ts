import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { stopCanvasCommentReply } from "#agent/chat/commentReplies.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

/**
 * Stop the agent's reply to a canvas comment
 *
 * @tag Comments
 * @body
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
      Permission.VIEWER,
    );

    const body = await parseJsonBody(context.req.raw);
    if (typeof body.selector !== "string") {
      throw badRequestResponse("selector is required");
    }

    return jsonResponse({
      stopped: stopCanvasCommentReply(spaceId, documentId, body.selector),
    });
  }, "Failed to stop the comment reply");
