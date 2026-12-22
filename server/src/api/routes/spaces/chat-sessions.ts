import { appOfPrincipal } from "#acl/apps.ts";
import { authenticateJobTokenOrSpaceRole, type CallerCredentials } from "#acl/guards.ts";
import { channelOfBotPrincipal, Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import {
  authenticateChatCaller,
  requireChatSession,
  toChatSessionSummary,
} from "#chat/access.ts";
import { postChatMessage, withRunning } from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import type { StoredChatSession } from "#core/types.ts";
import { appLogger } from "#observability/logger.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { agentRunners } from "#runners/runners.ts";
import type { AccessServices } from "#services/services.ts";

const MAX_MANAGED_BOTS = 12;
const MAX_NAME_CHARS = 60;
const MAX_TEXT_CHARS = 20_000;

/**
 * List the space's bot channels with their thread counts, or with `?parent=` a channel's threads
 *
 * @tag AI
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { services, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const parent = new URL(context.req.url).searchParams.get("parent");

    if (parent) {
      await requireChatSession(services, credentials, spaceId, parent, "read");
      const threads = await invoke(spaceId, "chat.threads", { parentSessionId: parent });
      return jsonResponse({
        sessions: threads.map((thread) => ({
          ...withRunning(toChatSessionSummary(thread)),
          messageCount: thread.messageCount,
        })),
      });
    }

    const { userId } = await authenticateChatCaller(services, credentials, spaceId);
    const channels = await invoke(spaceId, "chat.channels", { viewerId: userId });
    const runnersOf = new Map<string, Promise<string[]>>();
    const nodesOf = (owner: string) => {
      let names = runnersOf.get(owner);
      if (!names) {
        names = agentRunners(services, { spaceId, userId: owner }).then((runners) =>
          runners.map((runner) => runner.name),
        );
        runnersOf.set(owner, names);
      }
      return names;
    };
    return jsonResponse({
      sessions: await Promise.all(
        channels.map(async (channel) => ({
          ...withRunning(toChatSessionSummary(channel)),
          threadCount: channel.threadCount,
          unreadCount: channel.unreadCount,
          lastMessageSeq: channel.lastMessageSeq,
          lastMessageAt: channel.lastMessageAt,
          lastMessagePreview: channel.lastMessagePreview,
          lastMessageAuthorId: channel.lastMessageAuthorId,
          ...(channel.node
            ? { nodeOnline: (await nodesOf(channel.createdBy)).includes(channel.node) }
            : {}),
        })),
      ),
    });
  }, "Failed to list chat sessions");

async function requireBotManager(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<{
  parent: StoredChatSession | null;
  principal: string;
  jobToken: string;
  spawned: number;
}> {
  const auth = await authenticateJobTokenOrSpaceRole(
    services,
    credentials,
    spaceId,
    Permission.EDITOR,
  );
  const principal = auth.type === "user" ? auth.user.id : auth.userId;
  if (!principal || !credentials.jobToken) {
    throw badRequestResponse("Only a bot can manage bots");
  }
  const jobToken = credentials.jobToken;

  const parentId = channelOfBotPrincipal(principal);
  if (!parentId) {
    if (!appOfPrincipal(principal)) {
      throw badRequestResponse("Only a bot can manage bots");
    }
    return {
      parent: null,
      principal,
      jobToken,
      spawned: await invoke(spaceId, "chat.countChannelsCreatedBy", {
        createdBy: principal,
      }),
    };
  }

  const parent = await invoke(spaceId, "chat.get", { sessionId: parentId });
  if (!parent || parent.visibility !== "space" || parent.parentSessionId) {
    throw notFoundResponse("Bot");
  }
  if (parent.archived) {
    throw badRequestResponse("An archived bot cannot spawn bots");
  }
  return {
    parent,
    principal,
    jobToken,
    spawned: await invoke(spaceId, "chat.countManagedBots", { parentId: parent.id }),
  };
}

function optionalText(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw badRequestResponse(`${name} must be a string`);
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > MAX_TEXT_CHARS) {
    throw badRequestResponse(`${name} must be at most ${MAX_TEXT_CHARS} characters`);
  }
  return text;
}

/**
 * Spawn a bot managed by the calling bot, or by the calling server app
 *
 * @tag AI
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { services, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const { parent, principal, jobToken, spawned } = await requireBotManager(
      services,
      credentials,
      spaceId,
    );

    if (spawned >= MAX_MANAGED_BOTS) {
      throw badRequestResponse(
        parent
          ? `This bot already manages ${MAX_MANAGED_BOTS} bots; archive or remove one first.`
          : `This app already spawned ${MAX_MANAGED_BOTS} bots; archive or remove one first.`,
      );
    }

    const body = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    const name = optionalText(body, "name");
    if (!name) throw badRequestResponse("name is required");
    if (name.length > MAX_NAME_CHARS) {
      throw badRequestResponse(`name must be at most ${MAX_NAME_CHARS} characters`);
    }
    const rolePrompt = optionalText(body, "rolePrompt");
    const task = optionalText(body, "task");
    const node = optionalText(body, "node");
    const nodeAgent = optionalText(body, "nodeAgent");
    if (node || nodeAgent) {
      if (!node || !nodeAgent) {
        throw badRequestResponse("node and nodeAgent go together");
      }
      const owner = parent?.createdBy ?? principal;
      const runner = (await agentRunners(services, { spaceId, userId: owner })).find(
        (candidate) => candidate.name === node,
      );
      if (!runner) {
        throw badRequestResponse(`No node or runner "${node}" can run agents for you`);
      }
      if (!runner.description.agents.includes(nodeAgent)) {
        throw badRequestResponse(`"${node}" has no "${nodeAgent}" agent`);
      }
    }

    const bot = await invoke(
      spaceId,
      "chat.create",
      {
        session: {
          title: name,
          source: parent?.source ?? "chat",
          visibility: "space",
          access: node !== undefined || !parent || parent.node ? "editor" : parent.access,
          rolePrompt: rolePrompt ?? null,
          avatar: null,
          node: node ?? parent?.node ?? null,
          nodeAgent: nodeAgent ?? parent?.nodeAgent ?? null,
          managedBy: parent?.id ?? null,
          parentSessionId: null,
          threadRootSeq: null,
        },
      },
      { userId: parent?.createdBy ?? principal },
    );
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.chat,
      data: { sessionId: bot.id, parentSessionId: null, state: "created" },
    });

    if (task) {
      postChatMessage(
        services,
        bot,
        {
          authorId: principal,
          text: task,
          attachments: [],
          imageAttachments: [],
          fromBot: parent?.id ?? principal,
        },
        jobToken,
      ).catch((error) =>
        appLogger.error("Managed bot task failed", {
          spaceId,
          sessionId: bot.id,
          error,
        }),
      );
    }

    return jsonResponse({ bot: toChatSessionSummary(bot) });
  }, "Failed to spawn bot");
