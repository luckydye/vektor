import type { ChatImage, ChatImageAttachment } from "#api/provider/types.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { ChatMessageRow, ChatSessionRow } from "./rows.ts";
import { mentionsToText } from "#utils/markdown.ts";

export type ChatSessionSource = ChatSessionRow["source"];
export type ChatVisibility = ChatSessionRow["visibility"];
export type ChatAccess = ChatSessionRow["access"];

export type StoredChatSession = Omit<ChatSessionRow, "createdAt" | "updatedAt"> & {
  spaceId: string;
  createdAt: number;
  updatedAt: number;
};

export type ChatAttachment = {
  key: string;
  url: string;
  name: string;
  type: string;
  size: number;
  isImage: boolean;
};

type ChatMessageMetadata = {
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  thinking?: string | null;
  images?: ChatImage[];
  imageAttachments?: ChatImageAttachment[];
  toolName?: string;
  attachments?: ChatAttachment[];
  isError?: boolean;
  stopped?: true;
  documentId?: string;
  timeZone?: string;
  idAliases?: Record<string, string>;
  event?: { source: string; sentBy: string; data?: unknown };
  fromBot?: string;
  quiet?: boolean;
  roleApplied?: { callId: string };
  interrupted?: true;
  restart?: true;
};

export function isAnsweredRow(row: StoredChatMessage): boolean {
  return row.role === "user" && !!row.authorId && !row.metadata.quiet;
}

export type StoredChatMessage = {
  seq: number;
  sessionId: string;
  role: ChatMessageRow["role"];
  authorId: string | null;
  content: string;
  visible: boolean;
  metadata: ChatMessageMetadata;
  createdAt: number;
};

export type NewChatMessage = {
  role: ChatMessageRow["role"];
  authorId?: string | null;
  content: string;
  visible?: boolean;
  metadata?: ChatMessageMetadata;
  pending?: boolean;
};

export type ChatSessionSummary = {
  id: string;
  title: string;
  spaceId: string;
  source: ChatSessionSource;
  visibility: ChatVisibility;
  access: ChatAccess;
  rolePrompt: string | null;
  avatar: string | null;
  node: string | null;
  nodeAgent: string | null;
  managedBy: string | null;
  archived: boolean;
  createdBy: string;
  parentSessionId: string | null;
  threadRootSeq: number | null;
  createdAt: number;
  updatedAt: number;
};

export function toChatSessionSummary(session: StoredChatSession): ChatSessionSummary {
  return {
    id: session.id,
    title: mentionsToText(session.title),
    spaceId: session.spaceId,
    source: session.source,
    visibility: session.visibility,
    access: session.access,
    rolePrompt: session.rolePrompt,
    avatar: session.avatar,
    node: session.node,
    nodeAgent: session.nodeAgent,
    managedBy: session.managedBy,
    archived: session.archived,
    createdBy: session.createdBy,
    parentSessionId: session.parentSessionId,
    threadRootSeq: session.threadRootSeq,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export async function getChatSession(
  s: SpaceStore,
  sessionId: string,
): Promise<StoredChatSession | null> {
  return invoke<StoredChatSession | null>(s, "chat.get", { sessionId });
}

export async function isChatSessionArchived(
  s: SpaceStore,
  session: Pick<StoredChatSession, "archived" | "parentSessionId">,
): Promise<boolean> {
  return invoke<boolean>(s, "chat.isArchived", {
    archived: session.archived,
    parentSessionId: session.parentSessionId,
  });
}

export const MAX_CONSECUTIVE_BOT_MESSAGES = 6;

export async function countConsecutiveBotMessages(
  s: SpaceStore,
  sessionId: string,
): Promise<number> {
  return invoke<number>(s, "chat.countConsecutiveBotMessages", { sessionId });
}

export async function countManagedBots(s: SpaceStore, parentId: string): Promise<number> {
  return invoke<number>(s, "chat.countManagedBots", { parentId });
}

export async function countChannelsCreatedBy(
  s: SpaceStore,
  createdBy: string,
): Promise<number> {
  return invoke<number>(s, "chat.countChannelsCreatedBy", { createdBy });
}

export type ChatChannelListing = StoredChatSession & {
  threadCount: number;
  unreadCount: number;
  lastMessageSeq: number | null;
  lastMessageAt: number | null;
  lastMessagePreview: string | null;
  lastMessageAuthorId: string | null;
};

export async function listChannels(
  s: SpaceStore,
  viewerId: string,
): Promise<ChatChannelListing[]> {
  return invoke<ChatChannelListing[]>(s, "chat.channels", { viewerId });
}

export async function markChatRead(
  s: SpaceStore,
  sessionId: string,
  viewerId: string,
  throughSeq?: number,
): Promise<number> {
  return invoke<number>(s, "chat.markRead", { sessionId, viewerId, throughSeq });
}

export async function listThreads(
  s: SpaceStore,
  parentSessionId: string,
): Promise<Array<StoredChatSession & { messageCount: number }>> {
  return invoke<Array<StoredChatSession & { messageCount: number }>>(s, "chat.threads", {
    parentSessionId,
  });
}

export async function createChatSession(
  s: SpaceStore,
  session: {
    title: string;
    createdBy: string;
    source: ChatSessionSource;
    visibility: ChatVisibility;
    access: ChatAccess;
    rolePrompt: string | null;
    avatar: string | null;
    node: string | null;
    nodeAgent: string | null;
    managedBy: string | null;
    parentSessionId: string | null;
    threadRootSeq: number | null;
  },
): Promise<StoredChatSession> {
  return invoke<StoredChatSession>(
    s,
    "chat.create",
    { session },
    { userId: session.createdBy },
  );
}

export async function updateChannel(
  s: SpaceStore,
  channelId: string,
  patch: {
    title?: string;
    rolePrompt?: string | null;
    avatar?: string | null;
    access?: ChatAccess;
    archived?: boolean;
  },
  actorUserId: string,
): Promise<void> {
  const args: Record<string, unknown> = { channelId };
  if (patch.title !== undefined) args.title = patch.title;
  if (patch.rolePrompt !== undefined) {
    args.rolePrompt = patch.rolePrompt;
    args.rolePromptSet = true;
  }
  if (patch.avatar !== undefined) {
    args.avatar = patch.avatar;
    args.avatarSet = true;
  }
  if (patch.access !== undefined) args.access = patch.access;
  if (patch.archived !== undefined) args.archived = patch.archived;
  await invoke(s, "chat.updateChannel", args, { userId: actorUserId });
}

export async function deleteChatSession(
  s: SpaceStore,
  sessionId: string,
  actorUserId: string,
): Promise<string[]> {
  return invoke<string[]>(s, "chat.delete", { sessionId }, { userId: actorUserId });
}

export async function appendChatMessages(
  s: SpaceStore,
  sessionId: string,
  messages: NewChatMessage[],
): Promise<number[]> {
  if (messages.length === 0) return [];
  return invoke<number[]>(s, "chat.append", { sessionId, messages });
}

export async function listVisibleChatMessages(
  s: SpaceStore,
  sessionId: string,
  page: { beforeSeq?: number; limit: number },
): Promise<StoredChatMessage[]> {
  return invoke<StoredChatMessage[]>(s, "chat.messages", {
    sessionId,
    beforeSeq: page.beforeSeq,
    limit: page.limit,
  });
}

export async function listChatMessagesAfter(
  s: SpaceStore,
  sessionId: string,
  afterSeq: number,
): Promise<StoredChatMessage[]> {
  return invoke<StoredChatMessage[]>(s, "chat.listAfter", {
    sessionId,
    afterSeq,
  });
}

export async function listChatMessagesForToolCall(
  s: SpaceStore,
  sessionId: string,
  callId: string,
): Promise<StoredChatMessage[]> {
  return invoke<StoredChatMessage[]>(s, "chat.listForToolCall", {
    sessionId,
    callId,
  });
}

export async function getChatMessage(
  s: SpaceStore,
  sessionId: string,
  seq: number,
): Promise<StoredChatMessage | null> {
  return invoke<StoredChatMessage | null>(s, "chat.message", {
    sessionId,
    seq,
  });
}

export async function lastUserSeq(s: SpaceStore, sessionId: string): Promise<number> {
  return invoke<number>(s, "chat.lastUserSeq", { sessionId });
}

export async function updateChatSessionState(
  s: SpaceStore,
  sessionId: string,
  state: Partial<
    Pick<
      ChatSessionRow,
      "repliedThroughSeq" | "memory" | "memoryThroughSeq" | "shellSnapshot"
    >
  >,
): Promise<void> {
  const args: Record<string, unknown> = {
    sessionId,
    repliedThroughSeq: state.repliedThroughSeq,
    memory: state.memory,
    memoryThroughSeq: state.memoryThroughSeq,
  };
  if (state.shellSnapshot !== undefined) {
    args.shellSnapshot = state.shellSnapshot;
    args.shellSnapshotSet = true;
  }
  await invoke(s, "chat.updateState", args);
}

export async function restoreInterruptedChatTurns(
  s: SpaceStore,
  note: string,
): Promise<string[]> {
  return invoke<string[]>(s, "chat.restoreInterrupted", { note });
}
