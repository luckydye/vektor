import { type AcpStream, acpHttpClient, acpUpdateReader } from "@vektorapp/agent/acp";
import type { Accessor } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import { produce } from "solid-js/store";
import type { AgentEvent, ScreenEvent, ThreadEvent } from "#agent/agent.ts";
import { type AIChatMessage, api } from "#api/client.ts";
import type { ApprovalDecision, ApprovalRequest } from "#chat/approvals.ts";
import { connectRequestIn } from "#utils/connectRequest.ts";
import { startedTaskIn } from "#utils/subagentTask.ts";

type MessageIndex = { value: number | null };

export type ImageChatAttachment = {
  key: string;
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
};

export type ChatAttachment = {
  key: string;
  name: string;
  type: string;
  size: number;
  isImage: boolean;
};

export function useAIChat(options: {
  currentSessionId: Accessor<string | null>;
  currentSpaceId: Accessor<string | null | undefined>;
  documentId: () => string;
  messages: Accessor<AIChatMessage[]>;
  setMessages: SetStoreFunction<AIChatMessage[]>;
  isGenerating: Accessor<boolean>;
  setIsGenerating: (value: boolean) => void;
  refreshCurrentSession: () => Promise<void>;
  scrollToBottomIfFollowing: () => void;
  scrollThinkingToBottom: () => void;
}) {
  let abortController: AbortController | null = null;

  function pushMessage(message: AIChatMessage): number {
    const index = options.messages().length;
    options.setMessages(index, message);
    return index;
  }

  function buildDocumentReferenceContext(message: string): string {
    const references: Array<{ id: string; title: string }> = [];
    const seen = new Set<string>();
    const regex = /\[@?([^\]]+)\]\(doc:([^)]+)\)/g;
    for (const match of message.matchAll(regex)) {
      const title = match[1]?.trim();
      const id = match[2]?.trim();
      if (!title || !id || seen.has(id)) continue;
      seen.add(id);
      references.push({ id, title });
    }
    if (references.length === 0) return "";
    const lines = references.map(
      (document) => `- ${document.title} (documentId: ${document.id})`,
    );
    return `Referenced documents:\n${lines.join("\n")}\nUse these document IDs with tools when relevant.`;
  }

  function appendAssistantMessageChunk(text: string, index: MessageIndex) {
    if (!text) return;
    const existing = index.value === null ? null : options.messages()[index.value];
    if (existing?.role !== "assistant") {
      index.value = pushMessage({
        role: "assistant",
        content: text,
        timestamp: Date.now(),
      });
      return;
    }
    options.setMessages(index.value as number, "content", (content) => content + text);
  }

  function appendThinkingMessageChunk(text: string, index: MessageIndex) {
    if (!text) return;
    const existing = index.value === null ? null : options.messages()[index.value];
    if (existing?.role !== "thinking") {
      index.value = pushMessage({
        role: "thinking",
        content: text,
        timestamp: Date.now(),
      });
    } else {
      options.setMessages(index.value as number, "content", (content) => content + text);
    }
    options.scrollThinkingToBottom();
  }

  function appendToolEventMessage(
    event: Extract<AgentEvent, { type: "tool_call" | "tool_result" }>,
  ) {
    const connect =
      event.type === "tool_result" && !event.isError
        ? connectRequestIn(event.toolName, event.content)
        : null;
    const task =
      event.type === "tool_result" && !event.isError
        ? startedTaskIn(event.toolName, event.content)
        : null;
    pushMessage({
      role: connect ? "connect" : task ? "task" : "tool",
      ...(connect ? { connect } : {}),
      ...(task ? { task } : {}),
      content: event.type === "tool_call" ? event.toolArguments : event.content,
      timestamp: Date.now(),
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      toolPhase: event.type === "tool_call" ? "call" : "result",
      isError: event.type === "tool_result" ? event.isError : false,
    });
  }

  /**
   * Thinking rows from history are persisted and carry a seq. Rows without one
   * are the live "thinking" bubble of the current turn. Match on that instead
   * of an index: a refresh can replace the list and move the transient row
   * below the turn's start index, which used to leave it on screen forever.
   */
  function removeThinkingMessages() {
    options.setMessages((list) =>
      list.filter(
        (message) => !(message.role === "thinking" && message.seq === undefined),
      ),
    );
  }

  function appendStatusMessage(text: string) {
    const list = options.messages();
    const lastIndex = list.length - 1;
    const lastMessage = list[lastIndex];
    if (lastMessage?.role === "status") {
      const lines = lastMessage.content.split("\n").filter(Boolean);
      options.setMessages(
        lastIndex,
        produce((message) => {
          if (lines.at(-1) !== text) message.content = `${message.content}\n${text}`;
          message.timestamp = Date.now();
        }),
      );
      return;
    }

    pushMessage({ role: "status", content: text, timestamp: Date.now() });
  }

  function clearTransientStatusMessages() {
    options.setMessages((list) =>
      list.filter((message) => !(message.role === "status" && message.seq === undefined)),
    );
  }

  /** They only matter while the turn waits; the transcript keeps what was decided. */
  function removeApprovals() {
    options.setMessages((list) => list.filter((message) => message.role !== "approval"));
  }

  /** After the turn, the message it answered links to the thread. */
  function removeThreadLinks() {
    options.setMessages((list) => list.filter((message) => message.role !== "thread"));
  }

  function applyStreamEvent(
    event: AgentEvent,
    assistantMessageIndex: MessageIndex,
    thinkingMessageIndex: MessageIndex,
  ) {
    if (event.type === "text") {
      clearTransientStatusMessages();
      removeThinkingMessages();
      appendAssistantMessageChunk(event.text, assistantMessageIndex);
    } else if (event.type === "thinking") {
      clearTransientStatusMessages();
      appendThinkingMessageChunk(event.text, thinkingMessageIndex);
    } else if (event.type === "status") {
      // Later chunks start new rows, so that removing the status moves none of them.
      assistantMessageIndex.value = null;
      thinkingMessageIndex.value = null;
      appendStatusMessage(event.text);
    } else if (event.type === "screen") {
      pushMessage({
        role: "screen",
        content: event.task,
        timestamp: Date.now(),
        screen: {
          spaceId: options.currentSpaceId() as string,
          sessionId: event.sessionId,
          runner: event.runner,
        },
      });
    } else if (event.type === "thread") {
      assistantMessageIndex.value = null;
      thinkingMessageIndex.value = null;
      pushMessage({
        role: "thread",
        content: event.title,
        timestamp: Date.now(),
        threadId: event.sessionId,
      });
    } else if (event.type === "approval_request") {
      const { id, action, details, expiresAt } = event;
      assistantMessageIndex.value = null;
      pushMessage({
        role: "approval",
        content: action,
        timestamp: Date.now(),
        approval: { id, action, details, expiresAt },
      });
    } else if (event.type === "approval_decision") {
      const { id, decision, by } = event;
      options.setMessages(
        (message) => message.approval?.id === id,
        produce((message) => {
          if (message.approval) message.approval.outcome = { decision, by };
        }),
      );
    } else {
      removeThinkingMessages();
      assistantMessageIndex.value = null;
      thinkingMessageIndex.value = null;
      if (event.type === "tool_call") {
        clearTransientStatusMessages();
      }
      appendToolEventMessage(event);
    }
    options.scrollToBottomIfFollowing();
  }

  type QueuedPrompt = {
    sessionId: string;
    spaceId: string;
    params: Record<string, unknown>;
    resolve: () => void;
  };

  /**
   * Prompts submitted while a turn runs wait here and are sent one at a time,
   * in order. The previous implementation held a single "queued stream" slot
   * and aborted the previous request when another arrived, so all but the last
   * queued message lost their stream (they were still posted server-side, but
   * the UI could not show or follow them).
   */
  let queuedPrompts: QueuedPrompt[] = [];
  let turnActive = false;

  function open(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown> & { sessionId: string; spaceId: string },
    signal: AbortSignal,
  ) {
    return acpHttpClient("/api/v1/chat/acp").stream(method, params, signal);
  }

  function discardQueued() {
    for (const prompt of queuedPrompts) prompt.resolve();
    queuedPrompts = [];
    // Queued prompts are shown optimistically before they are persisted.
    // Dropping the prompt without dropping its row would leave a ghost that
    // every later reload keeps re-adding as a pending message.
    options.setMessages((list) =>
      list.filter((message) => message.seq !== undefined || message.role === "screen"),
    );
  }

  function pumpQueuedPrompts() {
    if (turnActive) return;
    const sessionId = options.currentSessionId();
    if (!sessionId) return;
    const index = queuedPrompts.findIndex((prompt) => prompt.sessionId === sessionId);
    if (index === -1) return;
    const [next] = queuedPrompts.splice(index, 1);
    turnActive = true;
    const controller = new AbortController();
    void readTurn(
      next.sessionId,
      open(
        "session/prompt",
        {
          sessionId: next.sessionId,
          spaceId: next.spaceId,
          ...next.params,
        },
        controller.signal,
      ),
      controller,
    ).finally(() => {
      turnActive = false;
      next.resolve();
      pumpQueuedPrompts();
    });
  }

  async function streamTurn(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown>,
  ) {
    const sessionId = options.currentSessionId();
    const spaceId = options.currentSpaceId();
    if (!sessionId || !spaceId) return;
    if (method === "session/prompt") {
      await new Promise<void>((resolve) => {
        queuedPrompts.push({ sessionId, spaceId, params, resolve });
        pumpQueuedPrompts();
      });
      return;
    }
    if (turnActive) return;
    turnActive = true;
    const controller = new AbortController();
    try {
      await readTurn(
        sessionId,
        open(method, { sessionId, spaceId, ...params }, controller.signal),
        controller,
      );
    } finally {
      turnActive = false;
      pumpQueuedPrompts();
    }
  }

  async function readTurn(
    sessionId: string,
    stream: Promise<AcpStream>,
    controller: AbortController,
  ) {
    options.setIsGenerating(true);
    abortController = controller;
    const assistantMessageIndex: MessageIndex = { value: null };
    const thinkingMessageIndex: MessageIndex = { value: null };

    const finishTurnVisuals = () => {
      if (options.currentSessionId() !== sessionId) return;
      clearTransientStatusMessages();
      removeThinkingMessages();
      removeApprovals();
      removeThreadLinks();
      options.scrollToBottomIfFollowing();
    };
    const settleGenerating = () => {
      if (abortController !== controller) return;
      abortController = null;
      options.setIsGenerating(false);
    };

    try {
      const onEvent = (event: AgentEvent | null) => {
        if (!event || options.currentSessionId() !== sessionId) return;
        applyStreamEvent(event, assistantMessageIndex, thinkingMessageIndex);
      };
      const readUpdate = acpUpdateReader();
      await (await stream).read({
        onUpdate: (update) => onEvent(readUpdate(update)),
        onNotification: (method, params) => {
          if (method === "vektor/screen") onEvent(params as ScreenEvent);
          if (method === "vektor/thread") onEvent(params as ThreadEvent);
          if (method === "vektor/approval") {
            onEvent(params as ApprovalRequest | ApprovalDecision);
          }
        },
      });
      // The turn is over as far as the reader is concerned. Stop "generating"
      // before reloading messages: a slow reload must not leave the composer
      // and the bot's typing state stuck after the last chunk was rendered.
      finishTurnVisuals();
      settleGenerating();
      await options.refreshCurrentSession();
    } catch (error) {
      if (
        !(error instanceof DOMException && error.name === "AbortError") &&
        options.currentSessionId() === sessionId
      ) {
        const errorMessage =
          error instanceof Error ? error.message : "AI generation failed";
        pushMessage({
          role: "assistant",
          content: `Sorry, I encountered an error: ${errorMessage}`,
          timestamp: Date.now(),
        });
      }
    } finally {
      finishTurnVisuals();
      settleGenerating();
    }
  }

  async function completeResponse(
    userMessage: string,
    additionalContext = "",
    imageAttachments: ImageChatAttachment[] = [],
    attachments: ChatAttachment[] = [],
  ) {
    await streamTurn("session/prompt", {
      documentId: options.documentId() || undefined,
      prompt: [{ type: "text", text: userMessage }],
      imageAttachments,
      attachments,
      additionalContext: additionalContext || undefined,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  async function reconnectSession() {
    await streamTurn("session/load", {});
  }

  function detachStream() {
    const controller = abortController;
    abortController = null;
    options.setIsGenerating(false);
    controller?.abort();
    // Do not wait for an aborted stream to unwind before dropping its live
    // rows: some transports can keep the body open for a while.
    removeThinkingMessages();
    clearTransientStatusMessages();
    removeApprovals();
    removeThreadLinks();
  }

  function cancelGeneration() {
    const sessionId = options.currentSessionId();
    const spaceId = options.currentSpaceId();
    if (sessionId && spaceId) {
      void api.chatSessions.cancel(spaceId, sessionId);
    }
    detachStream();
  }

  return {
    buildDocumentReferenceContext,
    completeResponse,
    reconnectSession,
    cancelGeneration,
    detachStream,
    discardQueued,
  };
}
