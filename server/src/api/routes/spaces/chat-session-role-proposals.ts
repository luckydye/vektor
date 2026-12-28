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
import { requireChatSession } from "#chat/access.ts";
import { invoke } from "#core/client.ts";

import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

const sameRole = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").trim() === (b ?? "").trim();

/**
 * Apply a role change the bot proposed in this channel or thread
 *
 * The proposal is the bot's `propose_role_update` call, named by `callId`. It is
 * applied only while the role still reads as it did when proposed, and the
 * application is logged in the session as a quiet message by the editor: that is
 * what marks the proposal applied, and how the bot learns of it.
 *
 * @tag AI
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { services, credentials } = context.var;
    if (credentials.jobToken) {
      throw forbiddenResponse("Only a person can apply a role proposal");
    }
    const spaceId = requireParam(context.var.params, "spaceId");
    const sessionId = requireParam(context.var.params, "sessionId");
    const { session, channel, userId } = await requireChatSession(
      services,
      credentials,
      spaceId,
      sessionId,
      "edit",
    );
    if (session.visibility !== "space") {
      throw badRequestResponse("Only a bot has a role to change");
    }

    const { callId } = await parseJsonBody<Record<string, unknown>>(context.req.raw);
    if (typeof callId !== "string" || !callId) {
      throw badRequestResponse("callId is required");
    }

    const rows = await invoke(spaceId, "chat.listForToolCall", { sessionId, callId });
    const call = rows
      .flatMap((row) => row.metadata.tool_calls ?? [])
      .find((candidate) => candidate.id === callId);
    if (call?.function.name !== "propose_role_update") {
      throw notFoundResponse("Role proposal");
    }
    if (rows.some((row) => row.metadata.roleApplied?.callId === callId)) {
      return jsonResponse({ applied: true });
    }

    const { rolePrompt } = JSON.parse(call.function.arguments) as {
      rolePrompt?: unknown;
    };
    if (typeof rolePrompt !== "string" || !rolePrompt.trim()) {
      throw badRequestResponse("The proposal holds no role text");
    }
    const result = rows.find((row) => row.metadata.tool_call_id === callId);
    const previous = result
      ? (JSON.parse(result.content) as { previous?: unknown }).previous
      : undefined;
    if (
      (previous !== null && typeof previous !== "string") ||
      !sameRole(previous, channel.rolePrompt)
    ) {
      throw errorResponse("The role changed since this was proposed", 409);
    }

    await invoke(
      spaceId,
      "chat.updateChannel",
      { channelId: channel.id, rolePrompt: rolePrompt.trim() },
      { userId },
    );
    await invoke(spaceId, "chat.append", {
      sessionId,
      messages: [
        {
          role: "user",
          authorId: userId,
          content: "Applied your proposed role update.",
          metadata: { quiet: true, roleApplied: { callId } },
        },
      ],
    });
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.chat,
      data: { sessionId, parentSessionId: session.parentSessionId, state: "updated" },
    });
    return jsonResponse({ applied: true });
  }, "Failed to apply the role proposal");
