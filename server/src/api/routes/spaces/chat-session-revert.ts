import { requireChatSession, verifyAccess } from "#acl/guards.ts";
import { channelOfBotPrincipal, Permission, ResourceType } from "#acl/permissions.ts";
import { revertChat } from "#agent/chatTurns.ts";
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { getChatMessage, listChatMessagesAfter } from "#db/space/chatSessions.ts";

/**
 * Rewind a session to one of your messages, to edit it
 *
 * Your message `seq` and everything after it leave the transcript and the
 * bot's context; a round still answering is stopped first. The rows are kept,
 * hidden. Returns the message's text and attachments, to post again. Rewinding
 * past someone else's message needs editor access to the space. Changes the
 * bot made to documents or files stay.
 *
 * @tag AI
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { platform, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId } = await requireChatSession(
      platform,
      credentials,
      spaceId,
      sessionId,
      "post",
    );

    const { seq } = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    if (typeof seq !== "number" || !Number.isSafeInteger(seq)) {
      throw badRequestResponse("seq must be a message's sequence number");
    }

    const store = await openSpaceStore(platform, spaceId);
    const message = await getChatMessage(store, sessionId, seq);
    if (!message || message.role !== "user" || !message.visible) {
      throw notFoundResponse("Message");
    }
    if (message.authorId !== userId) {
      throw forbiddenResponse("You can only rewind to a message of your own");
    }

    // Other people's posts go too; a bot's own scheduled tasks and replies are its.
    const later = await listChatMessagesAfter(store, sessionId, seq);
    const othersPosted = later.some(
      (row) =>
        row.role === "user" &&
        row.authorId !== null &&
        row.authorId !== userId &&
        !channelOfBotPrincipal(row.authorId),
    );
    if (othersPosted) {
      await verifyAccess(
        platform,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        userId,
        Permission.EDITOR,
      );
    }

    const result = await revertChat(store, session, seq);
    if (!result.ok) {
      throw errorResponse(
        "This message is already part of the bot's memory and can no longer be rewound.",
        409,
      );
    }
    return jsonResponse({
      content: message.content,
      attachments: message.metadata.attachments ?? [],
    });
  }, "Failed to rewind the chat");
