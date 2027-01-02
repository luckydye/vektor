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

/** Leaves room for the escapes of JSON in a tool's result. */
const MAX_WAITED_CHARS = 15_000;

const SUBAGENT_SOURCE = "subagent";

/** Threads whose result a turn waits for, so it is not reported too. After a restart it is. */
const awaited = new Set<string>();

export const isAwaited = (threadId: string): boolean => awaited.has(threadId);

/** A subagent's thread hangs on no message, and is managed by the chat it reports to. */
export const isSubagent = (session: StoredChatSession): boolean =>
  session.parentSessionId !== null && session.managedBy !== null;

/** Whether somebody sees a result that arrives after the turn; a job's session ends with it. */
export const canBeWoken = (session: StoredChatSession): boolean =>
  session.visibility === "space" || session.source === "chat";

type SubagentRound = {
  promise: Promise<void>;
  /** Set once the round is over. */
  report: NewChatMessage | null;
};

export function chatSubagents(options: {
  session: StoredChatSession;
  channel: StoredChatSession;
  ownerId: string;
  /** Creates the thread for an agent on the runner that it picks. */
  openOnRunner(
    create: (runner: string) => Promise<StoredChatSession>,
  ): Promise<StoredChatSession>;
  /** Resolves when the thread starts on the message. */
  post(thread: StoredChatSession, text: string): Promise<SubagentRound>;
  isRunning(threadId: string): boolean;
  stop(threadId: string): void;
  onError(error: unknown, threadId: string): void;
  /** Of the turn that starts them. */
  signal: AbortSignal;
}): SubagentThreads {
  const { session, channel, ownerId, signal } = options;
  const { openOnRunner, post, isRunning, stop, onError } = options;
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
      throw new Error(
        "Too many subagents ran without a person writing; report and stop.",
      );
    }
  }

  async function postAndWait(thread: StoredChatSession, text: string) {
    const stopThread = () => stop(thread.id);
    awaited.add(thread.id);
    try {
      const round = await post(thread, text);
      signal.addEventListener("abort", stopThread, { once: true });
      if (signal.aborted) stopThread();
      await round.promise;
      if (!round.report) throw new Error(`Subagent "${thread.title}" gave no result.`);
      const { content, metadata } = round.report;
      return {
        ...(metadata?.event?.data as SubagentReportData),
        result:
          content.length > MAX_WAITED_CHARS
            ? `${content.slice(0, MAX_WAITED_CHARS)}… (cut; read_chat with the threadId has all of it)`
            : content,
      };
    } finally {
      signal.removeEventListener("abort", stopThread);
      awaited.delete(thread.id);
    }
  }

  return async (call) => {
    if (call.action !== "stop" && !call.wait && !canBeWoken(session)) {
      throw new Error("Nothing can wake this session after your turn; set wait.");
    }
    if (call.action === "start") {
      await assertMayStart();
      const create = (runner: string | null) =>
        createThread({
          channel,
          rootSeq: null,
          title: call.title,
          source: session.source,
          userId: ownerId,
          managedBy: session.id,
          runner,
        });
      const thread = call.onRunner ? await openOnRunner(create) : await create(null);
      if (call.wait) return postAndWait(thread, call.task);
      await post(thread, call.task);
      return { threadId: thread.id, title: thread.title };
    }
    const thread = await find(call.threadId);
    if (call.action === "stop") {
      if (!isRunning(thread.id)) return "It was not running.";
      stop(thread.id);
      return "Stopped.";
    }
    if (call.wait) {
      if (isRunning(thread.id)) {
        throw new Error("It is still busy; message it without wait, or stop it first.");
      }
      return postAndWait(thread, call.message);
    }
    const busy = isRunning(thread.id);
    post(thread, call.message).catch((error) => onError(error, thread.id));
    return busy
      ? "Sent. It is still working on its current turn and will read this when the turn ends; use read_chat with its threadId to see what it is doing."
      : "Sent.";
  };
}

type SubagentReportData = { threadId: string; title: string; outcome: SubagentOutcome };

/** What the chat that started a subagent gets once the subagent answered `batch` with `rows`. */
export function subagentReport(
  thread: StoredChatSession,
  batch: StoredChatMessage[],
  rows: NewChatMessage[],
  outcome: SubagentOutcome,
): NewChatMessage {
  const answer = rows.findLast(
    (row) =>
      row.role === "assistant" && row.content.trim() && !row.metadata?.stopped,
  )?.content;
  const askedByChat = batch.some((row) => row.metadata.fromBot);
  return {
    role: "user",
    authorId: eventAuthor(SUBAGENT_SOURCE),
    content:
      outcome === "stopped"
        ? (answer ??
          "The subagent's turn was stopped before it answered; read_chat with its threadId shows its progress.")
        : (answer ?? "(It gave no answer.)"),
    metadata: {
      event: {
        source: SUBAGENT_SOURCE,
        sentBy: botPrincipal(thread.parentSessionId as string),
        data: {
          threadId: thread.id,
          title: thread.title,
          outcome,
        } satisfies SubagentReportData,
      },
      // Whoever stopped it knows, and whoever wrote in its thread reads the answer there.
      ...(outcome === "stopped" || !askedByChat ? { quiet: true } : {}),
    },
  };
}
