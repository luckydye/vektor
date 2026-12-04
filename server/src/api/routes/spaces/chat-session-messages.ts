import { appOfPrincipal } from "#acl/apps.ts";
import { requireChatSession } from "#acl/guards.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import { postChatMessage } from "#agent/chatTurns.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import {
  countConsecutiveBotMessages,
  isChatSessionArchived,
  listVisibleChatMessages,
  MAX_CONSECUTIVE_BOT_MESSAGES,
} from "#db/space/chatSessions.ts";
import { appLogger } from "#observability/logger.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_TEXT_CHARS = 20_000;

function intParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw badRequestResponse(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Page through a chat session's messages, newest page first: `?before=<seq>&limit=<n>`
 *
 * @tag AI
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { platform, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    await requireChatSession(platform, credentials, spaceId, sessionId, "read");

    const url = new URL(context.req.url);
    const limit = Math.min(intParam(url, "limit") ?? DEFAULT_LIMIT, MAX_LIMIT);
    const messages = await listVisibleChatMessages(
      await openSpaceStore(platform, spaceId),
      sessionId,
      { beforeSeq: intParam(url, "before"), limit },
    );
    return jsonResponse({
      // Inline images are the model's; the UI shows the uploads they came from.
      messages: messages.map(
        ({ metadata: { images: _images, ...metadata }, ...row }) => ({
          ...row,
          metadata,
        }),
      ),
      hasMore: messages.length === limit,
    });
  }, "Failed to list chat messages");

/**
 * Post a message to a chat session without streaming its round. A bot uses
 * this to message another bot; a person's tool could too.
 *
 * @tag AI
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { platform, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId, jobToken } = await requireChatSession(
      platform,
      credentials,
      spaceId,
      sessionId,
      "post",
    );

    const { text } = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    if (typeof text !== "string" || !text.trim()) {
      throw badRequestResponse("text is required");
    }
    if (text.length > MAX_TEXT_CHARS) {
      throw badRequestResponse(`text must be at most ${MAX_TEXT_CHARS} characters`);
    }

    const store = await openSpaceStore(platform, spaceId);
    if (await isChatSessionArchived(store, session)) {
      throw badRequestResponse("This bot is archived; restore it before posting");
    }

    // A bot posts as its channel; a server app, such as the Discord bot, as itself.
    const fromBot =
      channelOfBotPrincipal(userId) ?? (appOfPrincipal(userId) ? userId : null);
    if (fromBot) {
      if (session.visibility !== "space" || session.parentSessionId) {
        throw badRequestResponse("Bots can only message bot channels");
      }
      if (session.id === fromBot) {
        throw badRequestResponse("A bot cannot message itself");
      }
      const consecutive = await countConsecutiveBotMessages(store, session.id);
      if (consecutive >= MAX_CONSECUTIVE_BOT_MESSAGES) {
        throw badRequestResponse(
          "These bots have gone back and forth too many times without a person; stop here.",
        );
      }
    }

    // Not awaited: during a round the post waits for that round's reply, and
    // the round answering it announces itself when it starts.
    postChatMessage(
      platform,
      session,
      {
        authorId: userId,
        text: text.trim(),
        attachments: [],
        imageAttachments: [],
        ...(fromBot ? { fromBot } : {}),
      },
      jobToken,
    ).catch((error) =>
      appLogger.error("Chat message round failed", { spaceId, sessionId, error }),
    );
    return jsonResponse({ posted: true });
  }, "Failed to post chat message");
