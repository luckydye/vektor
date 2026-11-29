import { type Accessor, createSignal } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import { produce } from "solid-js/store";
import type { AgentEvent } from "#agent/core.ts";
import { type AIChatMessage, api } from "#api/client.ts";
import {
  type AcpStream,
  openAcpStream,
  readAcpStream,
} from "./ai-chat/providers/shared.ts";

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
  /**
   * The transcript, as a Solid store. The stream appends token by token, so a
   * per-message write (`setMessages(i, "content", …)`) is what keeps rendering
   * to the one bubble that changed.
   */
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
    const regex = /(?:@\[([^\]]+)\]|\[@([^\]]+)\])\(doc:([^)]+)\)/g;
    for (const match of message.matchAll(regex)) {
      const title = (match[1] ?? match[2])?.trim();
      const id = match[3]?.trim();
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
    pushMessage({
      role: "tool",
      content: event.type === "tool_call" ? event.toolArguments : event.content,
      timestamp: Date.now(),
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      toolPhase: event.type === "tool_call" ? "call" : "result",
      isError: event.type === "tool_result" ? event.isError : false,
    });
  }

  function removeThinkingMessages(startIndex: number) {
    options.setMessages((list) =>
      list.filter(
        (message, index) => !(index >= startIndex && message.role === "thinking"),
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

  function clearTransientStatusMessages(startIndex: number) {
    options.setMessages((list) =>
      list.filter(
        (message, index) => !(index >= startIndex && message.role === "status"),
      ),
    );
  }

  function applyStreamEvent(
    event: AgentEvent,
    assistantMessageIndex: MessageIndex,
    thinkingMessageIndex: MessageIndex,
    responseStartIndex: number,
  ) {
    if (event.type === "text") {
      removeThinkingMessages(responseStartIndex);
      appendAssistantMessageChunk(event.text, assistantMessageIndex);
    } else if (event.type === "thinking") {
      appendThinkingMessageChunk(event.text, thinkingMessageIndex);
    } else if (event.type === "status") {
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
    } else {
      removeThinkingMessages(responseStartIndex);
      assistantMessageIndex.value = null;
      thinkingMessageIndex.value = null;
      if (event.type === "tool_call") {
        clearTransientStatusMessages(responseStartIndex);
      }
      appendToolEventMessage(event);
    }
    options.scrollToBottomIfFollowing();
  }

  /**
   * A message sent while a round streams. It is posted at once, so the server
   * answers it in its next round together with anything else sent meanwhile;
   * its stream, which replays that round, is read once the current one ends.
   */
  let queuedStream: { stream: Promise<AcpStream>; controller: AbortController } | null =
    null;
  /**
   * What the queued messages say, shown until the transcript has them. The
   * server appends a queued message only once the reply it waited for is
   * written, so it is matched by text among rows newer than when it was sent.
   */
  const [queuedPosts, setQueuedPosts] = createSignal<
    Array<{ text: string; afterSeq: number }>
  >([]);
  const queued = () => queuedPosts().map((post) => post.text);
  const setQueued = (list: []) => setQueuedPosts(list);

  /** Drops the queued messages the transcript now shows. */
  function settleQueued() {
    const rows = options.messages().filter((message) => message.role === "user");
    setQueuedPosts((posts) =>
      posts.filter(
        (post) =>
          !rows.some(
            (row) =>
              row.seq !== undefined &&
              row.seq > post.afterSeq &&
              row.content === post.text,
          ),
      ),
    );
  }

  function newestSeq(): number {
    return options
      .messages()
      .reduce((max, message) => Math.max(max, message.seq ?? 0), 0);
  }

  function open(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown> & { sessionId: string; spaceId: string },
    signal: AbortSignal,
  ) {
    return openAcpStream({ url: "/api/v1/chat/acp", method, params, signal });
  }

  /** Drops a queued stream; what it posted stays posted and is answered all the same. */
  function discardQueued() {
    queuedStream?.controller.abort();
    queuedStream = null;
    setQueued([]);
  }

  /** Streams a turn of the current session into the transcript. */
  async function streamTurn(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown>,
    queuedText?: string,
  ) {
    const sessionId = options.currentSessionId();
    const spaceId = options.currentSpaceId();
    if (!sessionId || !spaceId) return;
    if (options.isGenerating()) {
      if (method !== "session/prompt") return;
      // Every queued message lands in the same next round; only the newest stream is read.
      queuedStream?.controller.abort();
      const controller = new AbortController();
      const stream = open(method, { sessionId, spaceId, ...params }, controller.signal);
      // Read, and its failure reported, once the current round ends.
      stream.catch(() => {});
      queuedStream = { stream, controller };
      if (queuedText) {
        const afterSeq = newestSeq();
        setQueuedPosts((list) => [...list, { text: queuedText, afterSeq }]);
      }
      return;
    }
    const controller = new AbortController();
    await readTurn(
      sessionId,
      open(method, { sessionId, spaceId, ...params }, controller.signal),
      controller,
    );
  }

  async function readTurn(
    sessionId: string,
    stream: Promise<AcpStream>,
    controller: AbortController,
  ) {
    options.setIsGenerating(true);
    abortController = controller;
    const responseStartIndex = options.messages().length;
    const assistantMessageIndex: MessageIndex = { value: null };
    const thinkingMessageIndex: MessageIndex = { value: null };

    try {
      await readAcpStream(await stream, (event) => {
        // A round that outlived its session belongs to the session it started in.
        if (options.currentSessionId() !== sessionId) return;
        applyStreamEvent(
          event,
          assistantMessageIndex,
          thinkingMessageIndex,
          responseStartIndex,
        );
      });
      await options.refreshCurrentSession();
      settleQueued();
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
      // Switching sessions clears the transcript; leave the one that replaced it alone.
      if (options.currentSessionId() === sessionId) {
        clearTransientStatusMessages(responseStartIndex);
        removeThinkingMessages(responseStartIndex);
        options.scrollToBottomIfFollowing();
      }
      // A detached round must not reset the one that replaced it.
      if (abortController === controller) {
        abortController = null;
        options.setIsGenerating(false);
      }
    }

    const next = queuedStream;
    queuedStream = null;
    if (!next) {
      // Nothing left to answer them; whatever the transcript lacks is not coming.
      setQueued([]);
      return;
    }
    if (options.currentSessionId() !== sessionId) {
      next.controller.abort();
      setQueued([]);
      return;
    }
    await readTurn(sessionId, next.stream, next.controller);
  }

  async function completeResponse(
    userMessage: string,
    additionalContext = "",
    imageAttachments: ImageChatAttachment[] = [],
    attachments: ChatAttachment[] = [],
  ) {
    await streamTurn(
      "session/prompt",
      {
        documentId: options.documentId() || undefined,
        prompt: [{ type: "text", text: userMessage }],
        imageAttachments,
        attachments,
        additionalContext: additionalContext || undefined,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      userMessage,
    );
  }

  /** Attach to the turn the server is running in the current session. */
  async function reconnectSession() {
    await streamTurn("session/load", {});
  }

  /**
   * Stops reading the round streamed here without cancelling it on the server;
   * coming back to the session reattaches to it.
   */
  function detachStream() {
    const controller = abortController;
    abortController = null;
    options.setIsGenerating(false);
    controller?.abort();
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
    queued,
    discardQueued,
  };
}
