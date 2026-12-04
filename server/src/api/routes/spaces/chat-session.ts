import { appOfPrincipal } from "#acl/apps.ts";
import { requireChatSession } from "#acl/guards.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import { cancelChatRound, withRunning } from "#agent/chatTurns.ts";
import { invalidateEventTriggers } from "#agent/eventTriggers.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openSpaceStore } from "#db/client/store.ts";
import {
  type ChatAccess,
  deleteChatSession,
  listThreads,
  type StoredChatSession,
  toChatSessionSummary,
  updateChannel,
} from "#db/space/chatSessions.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { closeChat } from "#runners/agents.ts";

/**
 * Read one chat session
 *
 * @tag AI
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session } = await requireChatSession(
      context.var.platform,
      context.var.credentials,
      spaceId,
      sessionId,
      "read",
    );
    return jsonResponse({ session: withRunning(toChatSessionSummary(session)) });
  }, "Failed to get chat session");

function optionalText(body: Record<string, unknown>, name: string) {
  const value = body[name];
  if (value === undefined) return undefined;
  if (value !== null && typeof value !== "string") {
    throw badRequestResponse(`${name} must be a string`);
  }
  return value?.trim() || null;
}

/**
 * A bot may archive or remove only the bots it manages, never other channels or
 * itself; an app only the bots it spawned.
 */
function assertMayManage(callerId: string, session: StoredChatSession): void {
  const callerBot = channelOfBotPrincipal(callerId);
  if (callerBot && session.managedBy !== callerBot) {
    throw notFoundResponse("Managed bot");
  }
  // An app has no channel to manage them under, so it may manage only the bots
  // it spawned.
  if (!callerBot && appOfPrincipal(callerId) && session.createdBy !== callerId) {
    throw notFoundResponse("Managed bot");
  }
}

/**
 * Edit a bot: its name, avatar, role prompt and access
 *
 * @tag AI
 * @jobToken
 * @body
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { platform, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId } = await requireChatSession(
      platform,
      credentials,
      spaceId,
      sessionId,
      "edit",
    );
    if (session.visibility !== "space" || session.parentSessionId) {
      throw badRequestResponse("Only a bot's channel can be edited");
    }

    const body = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    const title = optionalText(body, "title");
    if (title === null) throw badRequestResponse("title must not be empty");
    const access = body.access;
    if (access !== undefined && access !== "viewer" && access !== "editor") {
      throw badRequestResponse("access must be viewer or editor");
    }
    if (access === "viewer" && session.node) {
      throw badRequestResponse("A bot on a node takes posts from editors only");
    }
    const archived = body.archived;
    if (archived !== undefined && typeof archived !== "boolean") {
      throw badRequestResponse("archived must be a boolean");
    }
    if (archived !== undefined) assertMayManage(userId, session);

    const store = await openSpaceStore(platform, spaceId);
    await updateChannel(
      store,
      sessionId,
      {
        title,
        rolePrompt: optionalText(body, "rolePrompt"),
        avatar: optionalText(body, "avatar"),
        access: access as ChatAccess | undefined,
        archived: archived as boolean | undefined,
      },
      userId,
    );
    if (archived === true) {
      // Archiving stops whatever the bot and its threads were doing.
      const threads = await listThreads(store, sessionId);
      for (const id of [sessionId, ...threads.map((thread) => thread.id)]) {
        cancelChatRound(spaceId, id);
        closeChat({ spaceId, chatId: id });
      }
    }
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.chat,
      data: { sessionId, parentSessionId: null, state: "updated" },
    });
    return jsonResponse({ success: true });
  }, "Failed to update chat session");

/**
 * Delete a chat session; a bot's channel goes with its threads
 *
 * @tag AI
 * @jobToken
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { platform, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId } = await requireChatSession(
      platform,
      credentials,
      spaceId,
      sessionId,
      // A private session is its creator's; a bot and its threads are the editors'.
      "edit",
    );
    // A bot may remove only the bots it manages, never other channels or its own.
    assertMayManage(userId, session);

    const deleted = await deleteChatSession(
      await openSpaceStore(platform, spaceId),
      sessionId,
      userId,
    );
    invalidateEventTriggers(spaceId);
    for (const id of deleted) {
      cancelChatRound(spaceId, id);
      closeChat({ spaceId, chatId: id });
    }
    if (session.visibility === "space") {
      sendSyncEvent(spaceId, {
        topic: realtimeTopics.chat,
        data: { sessionId, parentSessionId: session.parentSessionId, state: "deleted" },
      });
    }
    return jsonResponse({ success: true });
  }, "Failed to delete chat session");
