import { channelOfBotPrincipal } from "#acl/permissions.ts";
import { requireChatSession } from "#agent/chatAccess.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { getExtension } from "#core/extensions.ts";
import { getOAuthIntegrationForUser } from "#core/oauthIntegrations.ts";
import { getSpaceSecretValue } from "#core/spaceSecrets.ts";
import {
  DISCORD_BOT_TOKEN_SECRET,
  DISCORD_EXTENSION_ID,
  sendDiscordDirectMessage,
} from "#integrations/discordBot.ts";

const MAX_TEXT_CHARS = 20_000;

/**
 * Send the bot's owner a Discord direct message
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
    const { session, userId } = await requireChatSession(
      platform,
      credentials,
      spaceId,
      sessionId,
      "read",
    );

    if (channelOfBotPrincipal(userId) !== session.id) {
      throw forbiddenResponse("Only this bot can message its owner");
    }

    const { text } = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    if (typeof text !== "string" || !text.trim()) {
      throw badRequestResponse("text is required");
    }
    if (text.length > MAX_TEXT_CHARS) {
      throw badRequestResponse(`text must be at most ${MAX_TEXT_CHARS} characters`);
    }

    const store = { platform, spaceId };
    if (!(await getExtension(store, DISCORD_EXTENSION_ID))) {
      throw badRequestResponse("The Discord extension is not enabled in this space");
    }
    const botToken = await getSpaceSecretValue(store, DISCORD_BOT_TOKEN_SECRET);
    if (!botToken) {
      throw badRequestResponse(
        "This space has no DISCORD_BOT_TOKEN secret, so the Discord bot cannot send messages",
      );
    }
    const linked = await getOAuthIntegrationForUser(
      store,
      session.createdBy,
      DISCORD_EXTENSION_ID,
    );
    if (!linked) {
      throw badRequestResponse(
        "The bot's owner has not linked their Discord account in this space. " +
          "Link it under Settings → Integrations → Discord.",
      );
    }

    await sendDiscordDirectMessage(
      botToken,
      linked.externalAccountId,
      `**${session.title}**\n${text.trim()}`,
    );
    return jsonResponse({ sent: true });
  }, "Failed to send Discord direct message");
