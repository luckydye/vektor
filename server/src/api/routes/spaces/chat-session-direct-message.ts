import { requireChatSession } from "#acl/guards.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { getExtension } from "#db/space/extensions.ts";
import { getOAuthIntegrationForUser } from "#db/space/oauthIntegrations.ts";
import { getSpaceSecretValue } from "#db/space/spaceSecrets.ts";
import {
  DISCORD_BOT_TOKEN_SECRET,
  DISCORD_EXTENSION_ID,
  sendDiscordDirectMessage,
} from "#integrations/discordBot.ts";
import {
  SLACK_BOT_TOKEN_SECRET,
  SLACK_EXTENSION_ID,
  sendSlackDirectMessage,
} from "#integrations/slackBot.ts";

const MAX_TEXT_CHARS = 20_000;

type ChatApp = "discord" | "slack";

function isChatApp(value: unknown): value is ChatApp {
  return value === "discord" || value === "slack";
}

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

    const { text, service: requestedService } = await parseJsonBody<
      Record<string, unknown>
    >(context.req.raw);
    if (typeof text !== "string" || !text.trim()) {
      throw badRequestResponse("text is required");
    }
    if (text.length > MAX_TEXT_CHARS) {
      throw badRequestResponse(`text must be at most ${MAX_TEXT_CHARS} characters`);
    }
    let requested: ChatApp | undefined;
    if (requestedService !== undefined) {
      if (!isChatApp(requestedService)) {
        throw badRequestResponse('service must be "discord" or "slack"');
      }
      requested = requestedService;
    }

    const store = { platform, spaceId };
    const tokens = new Map<ChatApp, string>();
    if (await getExtension(store, DISCORD_EXTENSION_ID)) {
      const token = await getSpaceSecretValue(store, DISCORD_BOT_TOKEN_SECRET);
      if (token) tokens.set("discord", token);
    }
    if (await getExtension(store, SLACK_EXTENSION_ID)) {
      const token = await getSpaceSecretValue(store, SLACK_BOT_TOKEN_SECRET);
      if (token) tokens.set("slack", token);
    }

    const available = [...tokens.keys()];
    if (available.length === 0) {
      throw badRequestResponse(
        "This space has no Discord or Slack bot token, so there is no chat app to send through",
      );
    }
    const service = requested ?? (available.length === 1 ? available[0] : null);
    if (!service) {
      throw badRequestResponse(
        "This space configures both Discord and Slack; pass service to choose one",
      );
    }
    const botToken = tokens.get(service);
    if (!botToken) {
      throw badRequestResponse(`The ${service} bot is not configured in this space`);
    }

    const linked = await getOAuthIntegrationForUser(
      store,
      session.createdBy,
      service,
    );
    if (!linked) {
      const label = service === "discord" ? "Discord" : "Slack";
      throw badRequestResponse(
        `The bot's owner has not linked their ${label} account in this space. ` +
          `Link it under Settings → Integrations → ${label}.`,
      );
    }

    const messageText = text.trim();
    if (service === "discord") {
      await sendDiscordDirectMessage(
        botToken,
        linked.externalAccountId,
        `**${session.title}**\n${messageText}`,
      );
    } else {
      await sendSlackDirectMessage(
        botToken,
        linked.externalAccountId,
        `*${session.title}*\n${messageText}`,
      );
    }
    return jsonResponse({ sent: true });
  }, "Failed to send direct message");
