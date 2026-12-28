import { botPrincipal, eventAuthor } from "#acl/permissions.ts";
import type { SubagentThreads } from "#agent/tools/subagents.ts";
import { createThread } from "#chat/threads.ts";
import { invoke } from "#core/client.ts";
import type {
  NewChatMessage,
  StoredChatMessage,
  StoredChatSession,
  SubagentOutcome,
} from "#core/types.ts";

const MAX_RUNNING = 5;
/** Subagents wake the chat that can start more of them, so without a person that has to end. */
const MAX_REPORTS_WITHOUT_PERSON = 20;

const SUBAGENT_SOURCE = "subagent";

/** A subagent's thread hangs on no message, and is managed by the chat it reports to. */
export const isSubagent = (session: StoredChatSession): boolean =>
  session.parentSessionId !== null && session.managedBy !== null;

/** Whether somebody sees a subagent's result that arrives after the turn; a job's session ends with it. */
export const hasSubagentThreads = (session: StoredChatSession): boolean =>
  !isSubagent(session) && (session.visibility === "space" || session.source === "chat");

export function chatSubagents(options: {
  session: StoredChatSession;
  channel: StoredChatSession;
  ownerId: string;
  /** Whether the chat can use a runner with an agent. */
  hasMachines: boolean;
  /** Resolves when the thread starts on the message. */
  post(thread: StoredChatSession, text: string): Promise<unknown>;
  isRunning(threadId: string): boolean;
  stop(threadId: string): void;
  onError(error: unknown, threadId: string): void;
}): SubagentThreads {
  const { session, channel, ownerId, hasMachines, post, isRunning, stop, onError } =
    options;
  const { spaceId } = session;

  async function find(threadId: string): Promise<StoredChatSession> {
    const thread = await invoke(spaceId, "chat.get", { sessionId: threadId });
    if (!thread || !isSubagent(thread) || thread.managedBy !== session.id) {
      throw new Error(`This conversation has no subagent "${threadId}".`);
    }
    return thread;
  }

  async function assertMayStart(): Promise<void> {
    const threads = await invoke(spaceId, "chat.threads", {
      parentSessionId: channel.id,
    });
    const running = threads.filter(
      (thread) => thread.managedBy === session.id && isRunning(thread.id),
    );
    if (running.length >= MAX_RUNNING) {
      throw new Error(
        `${MAX_RUNNING} subagents are already running; start this one when a result arrives.`,
      );
    }
    const rows = await invoke(spaceId, "chat.listAfter", {
      sessionId: session.id,
      afterSeq: session.memoryThroughSeq,
    });
    const isReport = (row: StoredChatMessage) =>
      row.metadata.event?.source === SUBAGENT_SOURCE;
    const lastOther = rows.findLastIndex((row) => !!row.authorId && !isReport(row));
    if (rows.slice(lastOther + 1).filter(isReport).length >= MAX_REPORTS_WITHOUT_PERSON) {
      throw new Error("Too many subagents ran without a person writing; report and stop.");
    }
  }

  return async (call) => {
    if (call.action === "start") {
      if (call.onMachine && !hasMachines) {
        throw new Error("No runner or shared node of this space can run an agent.");
      }
      await assertMayStart();
      const thread = await createThread({
        channel,
        rootSeq: null,
        title: call.title,
        source: session.source,
        userId: ownerId,
        managedBy: session.id,
        runsOnMachine: call.onMachine,
      });
      await post(thread, call.task);
      return { threadId: thread.id, title: thread.title };
    }
    const thread = await find(call.threadId);
    if (call.action === "stop") {
      if (!isRunning(thread.id)) return "It was not running.";
      stop(thread.id);
      return "Stopped.";
    }
    post(thread, call.message).catch((error) => onError(error, thread.id));
    return "Sent.";
  };
}

/** What the chat that started a subagent gets once the subagent answered `batch` with `rows`. */
export function subagentReport(
  thread: StoredChatSession,
  batch: StoredChatMessage[],
  rows: NewChatMessage[],
  outcome: SubagentOutcome,
): NewChatMessage {
  const answer = rows.findLast(
    (row) => row.role === "assistant" && row.content.trim(),
  )?.content;
  const askedByChat = batch.some((row) => row.metadata.fromBot);
  return {
    role: "user",
    authorId: eventAuthor(SUBAGENT_SOURCE),
    content: answer ?? "(It gave no answer.)",
    metadata: {
      event: {
        source: SUBAGENT_SOURCE,
        sentBy: botPrincipal(thread.parentSessionId as string),
        data: { threadId: thread.id, title: thread.title, outcome },
      },
      // Whoever stopped it knows, and whoever wrote in its thread reads the answer there.
      ...(outcome === "stopped" || !askedByChat ? { quiet: true } : {}),
    },
  };
}
