import type {
  AgentFetch,
  ChatMessage,
  ModelReply,
  ToolDefinition,
} from "#agent-lib/types.ts";
import {
  isOpenCodeProvider,
  type OpenCodeProvider,
  openCodeHeaders,
  openCodeUrl,
} from "./opencode.ts";
import {
  type PartialToolCall,
  ProviderHttpError,
  parseSSE,
  type ToolCallDelta,
} from "./stream.ts";

type OpenAICompatibleProvider =
  | {
      provider: "openai" | "openrouter" | "hetzner";
      apiKey: string;
      model: string;
    }
  | OpenCodeProvider
  | { provider: "cloudflare"; apiKey: string; model: string; accountId: string }
  | { provider: "workers-ai"; model: string };

const CHAT_COMPLETIONS_URLS: Record<
  Exclude<
    OpenAICompatibleProvider["provider"],
    OpenCodeProvider["provider"] | "cloudflare"
  >,
  string
> = {
  openai: "https://api.openai.com/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  hetzner: "https://inference.hetzner.com/v1/chat/completions",
  "workers-ai": "workers-ai:/v1/chat/completions",
};

function getChatCompletionsUrl(provider: OpenAICompatibleProvider): string {
  if (provider.provider === "cloudflare") {
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(provider.accountId)}/ai/v1/chat/completions`;
  }
  if (isOpenCodeProvider(provider)) {
    return openCodeUrl(provider.provider, "openai/v1/chat/completions");
  }
  return CHAT_COMPLETIONS_URLS[provider.provider];
}

function getChatCompletionsHeaders(
  provider: OpenAICompatibleProvider,
  sessionId?: string,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...("apiKey" in provider ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
    ...(isOpenCodeProvider(provider) ? openCodeHeaders(sessionId) : {}),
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

function toOpenAIResponsesTools(tools: ToolDefinition[]): unknown[] {
  return tools.map((tool) => ({ type: "function", ...tool.function, strict: false }));
}

/** Reasoning models need their earlier reasoning back between tool calls; OpenAI itself has no field for it. */
function toOpenAICompatibleMessages(
  provider: OpenAICompatibleProvider["provider"],
  messages: ChatMessage[],
): Array<Record<string, unknown>> {
  return messages.map((source) => {
    const { images, imageAttachments: _imageAttachments, thinking, ...rest } = source;
    const reasoningField = provider === "hetzner" ? "reasoning" : "reasoning_content";
    const message =
      thinking && provider !== "openai" ? { ...rest, [reasoningField]: thinking } : rest;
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
  fetch: AgentFetch;
  provider: OpenAICompatibleProvider;
  sessionId?: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onThinking?: (text: string) => void | Promise<void>;
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
}): Promise<ModelReply> {
  const response = await options.fetch(getChatCompletionsUrl(options.provider), {
    method: "POST",
    headers: getChatCompletionsHeaders(options.provider, options.sessionId),
    body: JSON.stringify({
      model: options.provider.model,
      messages: toOpenAICompatibleMessages(options.provider.provider, options.messages),
      tools: options.tools,
      stream: true,
    }),
    signal: options.signal,
  });

  if (!response.ok || !response.body) {
    throw new ProviderHttpError(
      options.provider.provider,
      response,
      await response.text(),
    );
  }

  const pendingCalls = new Map<number, PartialToolCall>();
  let content = "";
  let thinking = "";
  let finishReason = "stop";

  for await (const chunk of parseSSE(response.body)) {
    const choices = chunk.choices as
      | Array<{
          delta: {
            content?: string | null;
            reasoning_content?: string | null;
            /** OpenRouter's and Hetzner's name for `reasoning_content`. */
            reasoning?: string | null;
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

    const thinkingDelta = delta.reasoning_content || delta.reasoning;
    if (thinkingDelta) {
      thinking += thinkingDelta;
      await options.onThinking?.(thinkingDelta);
    }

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
      ...(thinking ? { thinking } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finishReason,
  };
}

export async function callOpenAIResponses(options: {
  fetch: AgentFetch;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  store?: false;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
}): Promise<ModelReply> {
  const response = await options.fetch(options.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.apiKey}`,
      ...options.headers,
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
  });

  if (!response.ok || !response.body) {
    throw new ProviderHttpError(options.label, response, await response.text());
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

export function proxyToOpenAICompatible(
  fetch: AgentFetch,
  provider: OpenAICompatibleProvider,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(getChatCompletionsUrl(provider), {
    method: "POST",
    headers: getChatCompletionsHeaders(provider),
    body: JSON.stringify({ ...body, model: provider.model }),
    signal,
  });
}
