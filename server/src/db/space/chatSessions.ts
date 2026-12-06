import type { ChatImage, ChatImageAttachment } from "#api/provider/types.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { ChatMessageRow, ChatSessionRow } from "#db/schema/space.ts";
import { mentionsToText } from "#utils/markdown.ts";

export type ChatSessionSource = ChatSessionRow["source"];
export type ChatVisibility = ChatSessionRow["visibility"];
export type ChatAccess = ChatSessionRow["access"];

export type StoredChatSession = Omit<ChatSessionRow, "createdAt" | "updatedAt"> & {
  spaceId: string;
  createdAt: number;
  updatedAt: number;
};

/** A file a user attached to their message, as the UI shows it. */
export type ChatAttachment = {
  key: string;
  url: string;
  name: string;
  type: string;
  size: number;
  isImage: boolean;
};

/** What a row carries besides its role and content. */
export type ChatMessageMetadata = {
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  thinking?: string | null;
  /** Images a tool produced, inline; uploads go in `imageAttachments`. */
  images?: ChatImage[];
  imageAttachments?: ChatImageAttachment[];
  /** On a tool row: the tool that produced it. */
  toolName?: string;
  attachments?: ChatAttachment[];
  /** A failed, cancelled or interrupted round's closing row. */
  isError?: boolean;
  /** A round the user stopped; shown quietly rather than as a failure. */
  stopped?: true;
  /** The document the poster had open. */
  documentId?: string;
  /** The poster's IANA time zone. */
  timeZone?: string;
  /** On an event row: where it came from, who posted it, and its payload. */
  event?: { source: string; sentBy: string; data?: unknown };
  /** The channel of the bot that posted this row, when one bot messaged another. */
  fromBot?: string;
  /** Read by the next round, but starts none and needs no answer of its own. */
  quiet?: boolean;
  /** On an editor's row applying the bot's role proposal made by this tool call. */
  roleApplied?: { callId: string };
  /** Work of a round a restart interrupted, kept for the round that resumes it. */
  interrupted?: true;
  /** On the model-only row telling a resumed round about the restart that interrupted it. */
  restart?: true;
};

/** Whether a round must answer `row`; see the core's answerable-row rule. */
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
  /** A step of the round still running; see the `pending` column. */
  pending?: boolean;
};

/** A session as clients list it; never its shell or memory. */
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
  /** The bot channel that spawned and manages this one; null for a person's bot. */
  managedBy: string | null;
  /** Retired but kept: hidden from the sidebar, and takes no new messages. */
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
    // Titles are flattened on read too: ones saved before creation-time flattening still hold raw mentions.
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

/**
 * Whether a session takes no new messages: it is archived, or it is a thread of
 * an archived channel.
 */
export async function isChatSessionArchived(
  s: SpaceStore,
  session: Pick<StoredChatSession, "archived" | "parentSessionId">,
): Promise<boolean> {
  return invoke<boolean>(s, "chat.isArchived", {
    archived: session.archived,
    parentSessionId: session.parentSessionId,
  });
}

/** How many bot messages one channel may take in a row before a person has to step in. */
export const MAX_CONSECUTIVE_BOT_MESSAGES = 6;

/** The newest answerable rows, counting back while each came from another bot. */
export async function countConsecutiveBotMessages(
  s: SpaceStore,
  sessionId: string,
): Promise<number> {
  return invoke<number>(s, "chat.countConsecutiveBotMessages", { sessionId });
}

/** How many bots a bot channel has spawned and still manages. */
export async function countManagedBots(s: SpaceStore, parentId: string): Promise<number> {
  return invoke<number>(s, "chat.countManagedBots", { parentId });
}

/** The bot channels a principal created; an app has no parent channel to count under. */
export async function countChannelsCreatedBy(
  s: SpaceStore,
  createdBy: string,
): Promise<number> {
  return invoke<number>(s, "chat.countChannelsCreatedBy", { createdBy });
}

/** Bot channels, newest activity first, with how many threads each has. */
export async function listChannels(
  s: SpaceStore,
): Promise<Array<StoredChatSession & { threadCount: number }>> {
  return invoke<Array<StoredChatSession & { threadCount: number }>>(s, "chat.channels");
}

/** A channel's threads, with how many visible messages each holds. */
export async function listThreads(
  s: SpaceStore,
  parentSessionId: string,
): Promise<Array<StoredChatSession & { messageCount: number }>> {
  return invoke<Array<StoredChatSession & { messageCount: number }>>(s, "chat.threads", {
    parentSessionId,
  });
}

/** Open an empty session; the server picks its id. A channel gets its bot's grant on the space. */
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

/** Edit a bot: its persona, and the access its grant carries. */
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
  // A null clears the column, while undefined leaves it alone; mark the field
  // present so the core can tell the two apart.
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

/**
 * Delete a session with its messages; a channel takes its threads, the bots it
 * manages, and their grants with it.
 */
export async function deleteChatSession(
  s: SpaceStore,
  sessionId: string,
  actorUserId: string,
): Promise<string[]> {
  return invoke<string[]>(s, "chat.delete", { sessionId }, { userId: actorUserId });
}

/** Append rows to a session's log, in order; returns their seqs. */
export async function appendChatMessages(
  s: SpaceStore,
  sessionId: string,
  messages: NewChatMessage[],
): Promise<number[]> {
  if (messages.length === 0) return [];
  return invoke<number[]>(s, "chat.append", { sessionId, messages });
}

/** One page of a session's visible rows, oldest first, ending before `beforeSeq`. */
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

/** Every row after `afterSeq`, oldest first: what the model reads past the memory. */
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

/**
 * The rows of a session whose metadata names a tool call: the call, its result,
 * and anything recorded about it since. Oldest first.
 */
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

/**
 * Rewinds a session to just before row `seq`: it and every row after it leave
 * the transcript and the model's context, but stay in the table. The caller
 * has stopped the session's round.
 */
export async function revertChatMessages(
  s: SpaceStore,
  sessionId: string,
  seq: number,
): Promise<void> {
  await invoke(s, "chat.revert", { sessionId, seq });
}

/**
 * The round's pending steps join the session: called as the round ends, in
 * the transaction that writes its last rows.
 */
export async function settlePendingChatMessages(
  s: SpaceStore,
  sessionId: string,
): Promise<void> {
  await invoke(s, "chat.settlePending", { sessionId });
}

/** The newest row a round must answer, or 0 when there is none. */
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

/**
 * Prepare every round a previous process left running for resuming. Rounds
 * live in that process's memory, so after a restart a user row past the
 * watermark has no agent behind it. The steps it had finished join the log,
 * marked as interrupted work, followed by `note` as a row only the model
 * reads; its session is returned to start its loop again. Those notes count
 * the restarts, so a round that keeps bringing the server down is closed
 * instead. Call before the server takes requests: past that point such a row
 * may have a live round.
 */
export async function restoreInterruptedChatTurns(
  s: SpaceStore,
  note: string,
): Promise<string[]> {
  return invoke<string[]>(s, "chat.restoreInterrupted", { note });
}
