import { requireChatSession } from "#agent/chat/access.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBodyOrEmpty,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

/**
 * Mark a chat session read, up to `seq` or to its latest message
 *
 * @tag AI
 * @body?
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
    const body = await parseJsonBodyOrEmpty<{ seq?: unknown }>(context.req.raw);
    if (
      body.seq !== undefined &&
      (typeof body.seq !== "number" || !Number.isSafeInteger(body.seq) || body.seq < 0)
    ) {
      throw badRequestResponse("seq must be a non-negative integer");
    }

    const lastReadSeq = await invoke({ platform, spaceId }, "chat.markRead", {
      sessionId: session.id,
      viewerId: userId,
      throughSeq: body.seq,
    });
    return jsonResponse({ lastReadSeq });
  }, "Failed to mark chat read");
