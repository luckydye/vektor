import type { SafeFetch } from "#utils/ssrf.ts";
import { resolveProviderUrl } from "./ollama.ts";
import type { ChatMessage } from "./types.ts";
import {
  type PartialToolCall,
  ProviderHttpError,
  parseSSE,
  type ToolCallDelta,
} from "./utils.ts";

type OpenAICompatibleProvider = {
  provider: "openai" | "openrouter" | "opencode-zen" | "opencode-go";
  apiKey: string;
  model: string;
};

const CHAT_COMPLETIONS_URLS: Record<OpenAICompatibleProvider["provider"], string> = {
  openai: "https://api.openai.com/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  "opencode-zen": "https://opencode.ai/zen/v1/chat/completions",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1/chat/completions",
};

export function getOpenAICompatibleChatCompletionsUrl(
  provider: OpenAICompatibleProvider,
): string {
  return CHAT_COMPLETIONS_URLS[provider.provider];
}

export function getOpenCodeSessionHeaders(
  provider: string,
  sessionId: string | undefined,
): Record<string, string> {
  if (provider !== "opencode-go") return {};
  return {
    "User-Agent": "vektor",
    ...(sessionId ? { "x-opencode-session": sessionId } : {}),
  };
}

export function getOpenAICompatibleHeaders(
  provider: OpenAICompatibleProvider,
  sessionId?: string,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${provider.apiKey}`,
    ...getOpenCodeSessionHeaders(provider.provider, sessionId),
  };
}

export function toOpenAIResponsesInput(messages: ChatMessage[]): unknown[] {
  const input: unknown[] = [];

  for (const message of messages) {
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content ?? "",
      });
      continue;
    }

    if (message.role === "assistant" && message.tool_calls?.length) {
      if (message.content) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text: message.content }],
        });
      }
      for (const toolCall of message.tool_calls) {
        input.push({
          type: "function_call",
          call_id: toolCall.id,
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
        });
      }
      continue;
    }

    const role = message.role === "system" ? "developer" : message.role;
    const content: Array<Record<string, unknown>> = [];
    if (message.content) {
      content.push({
        type: message.role === "assistant" ? "output_text" : "input_text",
        text: message.content,
      });
    }
    for (const image of message.images ?? []) {
      content.push({
        type: "input_image",
        image_url: `data:${image.mediaType};base64,${image.data}`,
      });
    }
    input.push({ role, content });
  }

  return input;
}

function toOpenAIResponsesTools(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    const functionTool = tool as {
      type?: string;
      function?: { name?: string; description?: string; parameters?: unknown };
    };
    if (functionTool.type !== "function" || !functionTool.function?.name) return tool;
    return {
      type: "function",
      name: functionTool.function.name,
      description: functionTool.function.description,
      parameters: functionTool.function.parameters,
      strict: false,
    };
  });
}

function toOpenAICompatibleMessages(
  messages: ChatMessage[],
): Array<Record<string, unknown>> {
  return messages.map(({ images, imageAttachments: _imageAttachments, ...message }) => {
    if (!images?.length) return message;

    const content: Array<Record<string, unknown>> = [];
    if (message.content) content.push({ type: "text", text: message.content });
    for (const image of images) {
      content.push({
        type: "image_url",
        image_url: { url: `data:${image.mediaType};base64,${image.data}` },
      });
    }
    return { ...message, content };
  });
}

export async function callOpenAICompatible(options: {
  provider: OpenAICompatibleProvider;
  sessionId?: string;
  messages: ChatMessage[];
  tools: unknown[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
}): Promise<{ message: ChatMessage; finishReason: string }> {
  const response = await fetch(getOpenAICompatibleChatCompletionsUrl(options.provider), {
    method: "POST",
    headers: getOpenAICompatibleHeaders(options.provider, options.sessionId),
    body: JSON.stringify({
      model: options.provider.model,
      messages: toOpenAICompatibleMessages(options.messages),
      tools: options.tools,
      stream: true,
    }),
    signal: options.signal,
  });

  if (!response.ok || !response.body) {
    throw new ProviderHttpError(
      options.provider.provider,
      response.status,
      await response.text(),
    );
  }

  const pendingCalls = new Map<number, PartialToolCall>();
  let content = "";
  let finishReason = "stop";

  for await (const chunk of parseSSE(response.body)) {
    const choices = chunk.choices as
      | Array<{
          delta: {
            content?: string | null;
            tool_calls?: Array<{
              index: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string | null;
        }>
      | undefined;

    if (!choices?.length) continue;
    const { delta, finish_reason } = choices[0]!;

    if (finish_reason) finishReason = finish_reason;

    if (delta.content) {
      content += delta.content;
      await options.onText?.(delta.content);
    }

    for (const tc of delta.tool_calls ?? []) {
      let pending = pendingCalls.get(tc.index);
      let changed = false;
      if (!pending) {
        pending = { id: tc.id ?? "", name: tc.function?.name ?? "", arguments: "" };
        pendingCalls.set(tc.index, pending);
        changed = true;
      } else {
        if (tc.id) pending.id = tc.id;
        if (tc.function?.name) {
          pending.name += tc.function.name;
          changed = true;
        }
      }
      const argsDelta = tc.function?.arguments ?? "";
      if (argsDelta) {
        pending.arguments += argsDelta;
        changed = true;
      }
      if (changed) {
        await options.onToolCallDelta?.({
          index: tc.index,
          ...(pending.id ? { id: pending.id } : {}),
          ...(pending.name ? { name: pending.name } : {}),
          ...(argsDelta ? { argumentsDelta: argsDelta } : {}),
        });
      }
    }
  }

  const toolCalls = [...pendingCalls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => ({
      id: tc.id,
      type: "function" as const,
      function: { name: tc.name, arguments: tc.arguments },
    }));

  return {
    message: {
      role: "assistant",
      content: content || null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finishReason,
  };
}

export async function callOpenAIResponses(options: {
  fetch: SafeFetch;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  sessionId?: string;
  store?: false;
  messages: ChatMessage[];
  tools: unknown[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
}): Promise<{ message: ChatMessage; finishReason: string }> {
  const response = await options.fetch(
    options.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.apiKey}`,
        ...getOpenCodeSessionHeaders(options.label, options.sessionId),
      },
      body: JSON.stringify({
        model: options.model,
        input: toOpenAIResponsesInput(options.messages),
        tools: toOpenAIResponsesTools(options.tools),
        stream: true,
        ...(options.store === false ? { store: false } : {}),
      }),
      signal: options.signal,
      redirect: "manual",
    },
    resolveProviderUrl,
  );

  if (!response.ok || !response.body) {
    throw new ProviderHttpError(options.label, response.status, await response.text());
  }

  let content = "";
  const output: Array<Record<string, unknown>> = [];
  let toolCount = 0;
  const toolIndexes = new Map<string, number>();
  const toolIndexFor = (key: string, create: boolean): number | undefined => {
    let index = toolIndexes.get(key);
    if (index === undefined && create) {
      index = toolCount++;
      toolIndexes.set(key, index);
    }
    return index;
  };
  for await (const chunk of parseSSE(response.body)) {
    if (chunk.type === "response.output_text.delta" && typeof chunk.delta === "string") {
      content += chunk.delta;
      await options.onText?.(chunk.delta);
    }
    if (chunk.type === "response.output_item.added") {
      const item = chunk.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") {
        const key = String(item.id ?? item.call_id ?? "");
        const index = toolIndexFor(key, true) as number;
        await options.onToolCallDelta?.({
          index,
          ...(typeof item.call_id === "string" ? { id: item.call_id } : {}),
          ...(typeof item.name === "string" ? { name: item.name } : {}),
          ...(typeof item.arguments === "string" && item.arguments
            ? { argumentsDelta: item.arguments }
            : {}),
        });
      }
    }
    if (
      chunk.type === "response.function_call_arguments.delta" &&
      typeof chunk.delta === "string"
    ) {
      const key = String(chunk.item_id ?? "");
      const index = toolIndexFor(key, false);
      if (index !== undefined)
        await options.onToolCallDelta?.({ index, argumentsDelta: chunk.delta });
    }
    if (chunk.type === "response.output_item.done" && chunk.item) {
      output.push(chunk.item as Record<string, unknown>);
    }
  }

  const toolCalls = output
    .filter((item) => item.type === "function_call")
    .map((item) => ({
      id: String(item.call_id ?? ""),
      type: "function" as const,
      function: {
        name: String(item.name ?? ""),
        arguments: String(item.arguments ?? "{}"),
      },
    }));

  return {
    message: {
      role: "assistant",
      content: content || null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finishReason: toolCalls.length ? "tool_calls" : "stop",
  };
}
