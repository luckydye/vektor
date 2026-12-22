import { appOfPrincipal } from "#acl/apps.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import { requireChatSession } from "#agent/chat/access.ts";
import { postChatMessage } from "#agent/chat/turns.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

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

const MAX_CONSECUTIVE_BOT_MESSAGES = 6;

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
    const messages = await invoke({ platform, spaceId }, "chat.messages", {
      sessionId,
      beforeSeq: intParam(url, "before"),
      limit,
    });
    return jsonResponse({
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

    const store = { platform, spaceId };
    if (
      await invoke(store, "chat.isArchived", {
        archived: session.archived,
        parentSessionId: session.parentSessionId,
      })
    ) {
      throw badRequestResponse("This bot is archived; restore it before posting");
    }

    const fromBot =
      channelOfBotPrincipal(userId) ?? (appOfPrincipal(userId) ? userId : null);
    if (fromBot) {
      if (session.visibility !== "space" || session.parentSessionId) {
        throw badRequestResponse("Bots can only message bot channels");
      }
      if (session.id === fromBot) {
        throw badRequestResponse("A bot cannot message itself");
      }
      const consecutive = await invoke(store, "chat.countConsecutiveBotMessages", {
        sessionId: session.id,
      });
      if (consecutive >= MAX_CONSECUTIVE_BOT_MESSAGES) {
        throw badRequestResponse(
          "These bots have gone back and forth too many times without a person; stop here.",
        );
      }
    }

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
