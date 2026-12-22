import type { AgentEvent } from "./events.ts";
import type { ModelCall } from "./model.ts";
import type { Mailbox } from "./subagents.ts";
import type { AgentTool, ToolCallStream, ToolContext } from "./tools.ts";
import type { ChatMessage, ModelReply } from "./types.ts";

export type AgentResult = {
  /** Everything the model said during the turn. */
  content: string;
  stopReason: string;
  /** What the turn added to the conversation, to be stored and passed in again next time. */
  messages: ChatMessage[];
};

/** Carries what the turn had added to the conversation when it failed. */
export class AgentTurnError extends Error {
  constructor(
    message: string,
    readonly messages: ChatMessage[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** One turn in progress. Steps decide from `messages` alone what to do next. */
export class Turn {
  /** Starts with the system message, then the history. */
  readonly messages: ChatMessage[];
  readonly historyEnd: number;
  readonly said: string[] = [];
  /** Tool calls being carried out while the model writes them, by their position in its reply. */
  readonly streams = new Map<number, ToolCallStream>();
  stopReason = "stop";
  finished = false;

  constructor(
    readonly options: {
      instructions: string;
      history: ChatMessage[];
      context?: string;
      tools: AgentTool[];
      callModel: (
        call: Omit<ModelCall, "fetch" | "provider" | "reserveTokens" | "sessionId">,
      ) => Promise<ModelReply>;
      toolContext: Omit<ToolContext, "endTurn">;
      mailbox?: Mailbox;
      onEvent?: (event: AgentEvent) => void | Promise<void>;
      onStep?: (messages: ChatMessage[]) => void | Promise<void>;
    },
  ) {
    this.messages = [
      { role: "system", content: options.instructions },
      ...options.history,
    ];
    this.historyEnd = this.messages.length;
    if (options.context) this.messages.push({ role: "user", content: options.context });
  }

  async emit(event: AgentEvent): Promise<void> {
    await this.options.onEvent?.(event);
  }

  async say(text: string): Promise<void> {
    this.said.push(text);
    await this.emit({ type: "text", text });
  }

  cancelStreams(): void {
    for (const stream of this.streams.values()) stream.cancel();
    this.streams.clear();
  }

  /** What the turn added so far. Images that are stored elsewhere are left out. */
  added(): ChatMessage[] {
    return this.messages
      .slice(this.historyEnd)
      .filter((m) => m.role !== "assistant" || m.content?.trim() || m.tool_calls?.length)
      .map(({ images, ...m }) => (m.imageAttachments ? m : { ...m, images }));
  }
}
