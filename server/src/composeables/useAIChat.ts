import type { Accessor } from "solid-js";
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

  let queuedStream: { stream: Promise<AcpStream>; controller: AbortController } | null =
    null;

  function open(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown> & { sessionId: string; spaceId: string },
    signal: AbortSignal,
  ) {
    return openAcpStream({ url: "/api/v1/chat/acp", method, params, signal });
  }

  function discardQueued() {
    queuedStream?.controller.abort();
    queuedStream = null;
  }

  async function streamTurn(
    method: "session/prompt" | "session/load",
    params: Record<string, unknown>,
  ) {
    const sessionId = options.currentSessionId();
    const spaceId = options.currentSpaceId();
    if (!sessionId || !spaceId) return;
    if (options.isGenerating()) {
      if (method !== "session/prompt") return;
      queuedStream?.controller.abort();
      const controller = new AbortController();
      const stream = open(method, { sessionId, spaceId, ...params }, controller.signal);
      stream.catch(() => {});
      queuedStream = { stream, controller };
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
        if (options.currentSessionId() !== sessionId) return;
        applyStreamEvent(
          event,
          assistantMessageIndex,
          thinkingMessageIndex,
          responseStartIndex,
        );
      });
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
      if (options.currentSessionId() === sessionId) {
        clearTransientStatusMessages(responseStartIndex);
        removeThinkingMessages(responseStartIndex);
        options.scrollToBottomIfFollowing();
      }
      if (abortController === controller) {
        abortController = null;
        options.setIsGenerating(false);
      }
    }

    const stillCurrent = options.currentSessionId() === sessionId;
    const next = stillCurrent ? queuedStream : null;
    if (next) queuedStream = null;
    if (!next) return;
    await readTurn(sessionId, next.stream, next.controller);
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
