import type { ToolCallDelta } from "./providers/stream.ts";
import {
  clipResult,
  describeTool,
  isToolImage,
  type ToolContext,
  ToolFailure,
} from "./tools.ts";
import type { Turn } from "./turn.ts";
import type { ChatMessage } from "./types.ts";

/** One kind of move in a turn. The first step that applies runs, and adds a message or finishes the turn. */
export type Step = {
  name: string;
  applies(turn: Turn): boolean;
  run(turn: Turn): Promise<void>;
};

type ToolCall = NonNullable<ChatMessage["tool_calls"]>[number];

const isEmptyReply = (message: ChatMessage) =>
  message.role === "assistant" && !message.tool_calls?.length && !message.content?.trim();

function unansweredToolCalls(messages: ChatMessage[]): ToolCall[] {
  const last = messages.findLastIndex((message) => message.role !== "tool");
  const answered = new Set(messages.slice(last + 1).map((m) => m.tool_call_id));
  return (messages[last]?.tool_calls ?? []).filter((call) => !answered.has(call.id));
}

async function runTool(
  turn: Turn,
  call: ToolCall,
  index: number,
  endTurn: ToolContext["endTurn"],
) {
  const { tools, toolContext } = turn.options;
  const { name } = call.function;
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool "${name}". Use one of the listed tools.`);

  if ("stream" in tool) {
    const stream = turn.streams.get(index) ?? tool.stream(toolContext);
    turn.streams.set(index, stream);
    const result = await stream.finish(call.function.arguments);
    turn.streams.delete(index);
    return result;
  }
  const args: unknown = JSON.parse(call.function.arguments || "{}") ?? {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`${name} arguments must be a JSON object.`);
  }
  return await tool.run(args as Record<string, unknown>, { ...toolContext, endTurn });
}

const answerToolCalls: Step = {
  name: "answer-tool-calls",
  applies: (turn) => unansweredToolCalls(turn.messages).length > 0,
  async run(turn) {
    const { tools, toolContext, onStep } = turn.options;
    const reply = turn.messages.findLast((message) => message.role === "assistant");
    const images: ChatMessage[] = [];
    let ending: { text?: string } | undefined;

    for (const call of unansweredToolCalls(turn.messages)) {
      const { name } = call.function;
      await turn.emit({
        type: "tool_call",
        toolCallId: call.id,
        toolName: name,
        toolArguments: call.function.arguments,
      });

      let result: unknown;
      let isError = false;
      try {
        const index = (reply?.tool_calls ?? []).indexOf(call);
        result = await runTool(turn, call, index, (text?: string) => {
          ending = { text };
        });
      } catch (error) {
        isError = true;
        result =
          error instanceof ToolFailure
            ? error.result
            : error instanceof Error
              ? error.message
              : String(error);
      }
      toolContext.signal?.throwIfAborted();

      if (isToolImage(result)) {
        const { description, mediaType, data, key, meta } = result;
        images.push({
          role: "user",
          content: `The image from ${name} (${call.id}): ${description}`,
          images: [{ mediaType, data }],
          imageAttachments: [{ key, mediaType }],
        });
        result = `${description}${meta === undefined ? "" : ` ${JSON.stringify(meta)}`} The image follows the tool results.`;
      }
      const content =
        typeof result === "string" ? result : (JSON.stringify(result) ?? "(no output)");
      await turn.emit({
        type: "tool_result",
        toolCallId: call.id,
        toolName: name,
        content,
        isError,
      });
      const limit = tools.find((tool) => tool.name === name)?.maxResultChars;
      turn.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: clipResult(content, limit),
      });
    }

    turn.cancelStreams();
    if (ending) {
      if (ending.text && !turn.said.join("").trim()) {
        await turn.say(ending.text);
        turn.messages.push({ role: "assistant", content: ending.text });
      }
      turn.finished = true;
    } else {
      turn.messages.push(...images);
    }
    await onStep?.(turn.added());
  },
};

const RETRY_PROMPT =
  "Continue the requested task now. Use the tools; do not only describe or plan the action. Otherwise provide a visible answer.";
const MAX_RETRIES = 2;

const retryEmptyReply: Step = {
  name: "retry-empty-reply",
  applies: (turn) => isEmptyReply(turn.messages.at(-1) as ChatMessage),
  async run(turn) {
    const lastProgress = turn.messages.findLastIndex(
      (message) => message.role === "assistant" && !isEmptyReply(message),
    );
    const retries = turn.messages
      .slice(Math.max(lastProgress, turn.historyEnd))
      .filter((message) => message.content === RETRY_PROMPT).length;
    if (retries >= MAX_RETRIES) {
      throw new Error(`The model returned an empty response ${retries + 1} times.`);
    }
    await turn.emit({
      type: "status",
      text: "Model planned an action but emitted no tool call; retrying.",
    });
    turn.messages.push({ role: "user", content: RETRY_PROMPT });
  },
};

const finishAfterReply: Step = {
  name: "finish-after-reply",
  applies: (turn) => turn.messages.at(-1)?.role === "assistant",
  async run(turn) {
    turn.finished = true;
  },
};

const readMailbox: Step = {
  name: "read-mailbox",
  applies: (turn) => !!turn.options.mailbox?.unread.length,
  async run(turn) {
    const messages = turn.options.mailbox?.read().join("\n");
    turn.messages.push({
      role: "user",
      content: `Messages from other agents:\n${messages}`,
    });
  },
};

const askModel: Step = {
  name: "ask-model",
  applies: () => true,
  async run(turn) {
    const { tools, toolContext, callModel } = turn.options;
    const partial = new Map<number, { name: string; args: string }>();
    const onToolCallDelta = ({ index, name, argumentsDelta }: ToolCallDelta) => {
      const call = partial.get(index) ?? { name: "", args: "" };
      partial.set(index, call);
      if (name !== undefined) call.name = name;
      if (argumentsDelta) call.args += argumentsDelta;

      const open = turn.streams.get(index);
      if (open) {
        if (argumentsDelta) open.push(argumentsDelta);
        return;
      }
      const tool = tools.find((candidate) => candidate.name === call.name);
      if (!tool || !("stream" in tool)) return;
      const stream = tool.stream(toolContext);
      turn.streams.set(index, stream);
      if (call.args) stream.push(call.args);
    };

    const { message, finishReason } = await callModel({
      messages: turn.messages,
      tools: tools.map(describeTool),
      signal: toolContext.signal,
      onText: (text) => turn.say(text),
      onThinking: (text) => turn.emit({ type: "thinking", text }),
      onToolCallDelta,
      onStatus: (text) => turn.emit({ type: "status", text }),
    });
    turn.messages.push(message);
    turn.stopReason = finishReason;
  },
};

export const builtInSteps: Step[] = [
  answerToolCalls,
  retryEmptyReply,
  finishAfterReply,
  readMailbox,
  askModel,
];

export async function runSteps(turn: Turn, steps: Step[]): Promise<void> {
  while (!turn.finished) {
    const step = steps.find((candidate) => candidate.applies(turn)) as Step;
    const before = turn.messages.length;
    await step.run(turn);
    if (!turn.finished && turn.messages.length <= before) {
      throw new Error(`The step "${step.name}" neither added a message nor finished`);
    }
  }
}
