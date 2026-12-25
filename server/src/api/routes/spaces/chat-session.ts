import { appOfPrincipal } from "#acl/apps.ts";
import { verifyAccess } from "#acl/guards.ts";
import { channelOfBotPrincipal, Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { requireChatSession, toChatSessionSummary } from "#chat/access.ts";
import { invalidateEventTriggers } from "#chat/eventTriggers.ts";
import { cancelChatRound, withRunning } from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import type { ChatAccess, ChatVisibility, StoredChatSession } from "#core/types.ts";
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
      context.var.services,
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

function assertMayManage(callerId: string, session: StoredChatSession): void {
  const callerBot = channelOfBotPrincipal(callerId);
  if (callerBot && session.managedBy !== callerBot) {
    throw notFoundResponse("Managed bot");
  }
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
    const { services, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId } = await requireChatSession(
      services,
      credentials,
      spaceId,
      sessionId,
      "edit",
    );
    if (session.parentSessionId) {
      throw badRequestResponse("Only a bot's channel can be edited");
    }

    const body = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    const title = optionalText(body, "title");
    if (title === null) throw badRequestResponse("title must not be empty");
    const visibility = body.visibility;
    if (
      visibility !== undefined &&
      visibility !== "space" &&
      visibility !== "private"
    ) {
      throw badRequestResponse("visibility must be space or private");
    }
    if (visibility === "space" && session.visibility !== "space") {
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        userId,
        Permission.EDITOR,
      );
    }
    const access = body.access;
    if (access !== undefined && access !== "viewer" && access !== "editor") {
      throw badRequestResponse("access must be viewer or editor");
    }
    const archived = body.archived;
    if (archived !== undefined && typeof archived !== "boolean") {
      throw badRequestResponse("archived must be a boolean");
    }
    if (archived !== undefined) assertMayManage(userId, session);

    await invoke(
      spaceId,
      "chat.updateChannel",
      {
        channelId: sessionId,
        title,
        rolePrompt: optionalText(body, "rolePrompt"),
        avatar: optionalText(body, "avatar"),
        visibility: visibility as ChatVisibility | undefined,
        access: access as ChatAccess | undefined,
        archived: archived as boolean | undefined,
      },
      { userId },
    );
    if (archived === true) {
      const threads = await invoke(spaceId, "chat.threads", {
        parentSessionId: sessionId,
      });
      for (const id of [sessionId, ...threads.map((thread) => thread.id)]) {
        cancelChatRound(spaceId, id);
        closeChat({ spaceId, chatId: id });
      }
    }
    if (session.visibility === "space" || visibility === "space") {
      sendSyncEvent(spaceId, {
        topic: realtimeTopics.chat,
        data: { sessionId, parentSessionId: null, state: "updated" },
      });
    }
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
    const { services, credentials } = context.var;
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, userId } = await requireChatSession(
      services,
      credentials,
      spaceId,
      sessionId,
      "edit",
    );
    assertMayManage(userId, session);

    const deleted = await invoke(spaceId, "chat.delete", { sessionId }, { userId });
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
