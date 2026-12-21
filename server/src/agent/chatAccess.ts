import { PermissionDeniedError, ResourceUnavailableError } from "#acl/errors.ts";
import {
  authenticateJobTokenOrSpaceRole,
  type CallerCredentials,
  verifyAccess,
} from "#acl/guards.ts";
import { createJobToken } from "#acl/jobToken.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  type ChatSessionSource,
  getChatSession,
  type StoredChatSession,
} from "#core/chatSessions.ts";
import type { Platform } from "#platform/platform.ts";

export async function authenticateChatCaller(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<{ userId: string; jobToken: string; source: ChatSessionSource }> {
  const auth = await authenticateJobTokenOrSpaceRole(
    platform,
    credentials,
    spaceId,
    Permission.VIEWER,
  );
  const userId = auth.type === "user" ? auth.user.id : auth.userId;
  if (!userId) throw new PermissionDeniedError("Chat sessions need a user");
  if (credentials.jobToken) {
    return { userId, jobToken: credentials.jobToken, source: "job" };
  }
  return {
    userId,
    jobToken: createJobToken(spaceId, userId, { app: "agent" }),
    source: "chat",
  };
}

export function chatRoleNeeded(
  channel: StoredChatSession,
  need: "read" | "post" | "edit",
): Permission {
  if (need === "read") return Permission.VIEWER;
  if (need === "edit") return Permission.EDITOR;
  return channel.access === "viewer" ? Permission.VIEWER : Permission.EDITOR;
}

export async function requireChatSession(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
  sessionId: string,
  need: "read" | "post" | "edit",
): Promise<{
  session: StoredChatSession;
  channel: StoredChatSession;
  userId: string;
  jobToken: string;
}> {
  const caller = await authenticateChatCaller(platform, credentials, spaceId);
  const store = { platform, spaceId };
  const session = await getChatSession(store, sessionId);
  if (!session) throw new ResourceUnavailableError("Chat session");
  if (session.visibility === "private") {
    if (session.createdBy !== caller.userId) {
      throw new ResourceUnavailableError("Chat session");
    }
    return { session, channel: session, ...caller };
  }
  const channel = session.parentSessionId
    ? await getChatSession(store, session.parentSessionId)
    : session;
  if (!channel) throw new ResourceUnavailableError("Chat session");
  await verifyAccess(
    platform,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    caller.userId,
    chatRoleNeeded(channel, need),
  );
  return { session, channel, ...caller };
}
