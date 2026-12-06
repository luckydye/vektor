import { callAnthropic } from "#api/provider/anthropic.ts";
import { callOllama } from "#api/provider/ollama.ts";
import {
  callOpenAICompatible,
  callOpenAIResponses,
} from "#api/provider/openaiCompatible.ts";
import type { AIProvider, ChatMessage } from "#api/provider/types.ts";
import { estimateModelInput, estimateTokens } from "#db/space/aiUsage.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

export type SettleAITokens = (actualTokens?: number) => Promise<void>;

export async function callModel(options: {
  fetch: SafeFetch;
  spaceId: string;
  provider: AIProvider;
  sessionId?: string;
  messages: ChatMessage[];
  tools: unknown[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onThinking?: (text: string) => void | Promise<void>;
  reserveAITokens: (inputTokens: number) => Promise<SettleAITokens>;
}): Promise<{ message: ChatMessage; finishReason: string }> {
  if (options.provider.provider === "integration") return callModelProvider(options);

  const inputTokens = estimateModelInput(options.messages, options.tools);
  const settle = await options.reserveAITokens(inputTokens);
  let output = "";
  let thinking = "";
  const trackedOptions = {
    ...options,
    onText: async (text: string) => {
      output += text;
      await options.onText?.(text);
    },
    onThinking: async (text: string) => {
      thinking += text;
      await options.onThinking?.(text);
    },
  };
  try {
    const result = await callModelProvider(trackedOptions);
    await settle(
      inputTokens +
        estimateTokens(result.message) +
        (result.message.thinking ? 0 : estimateTokens(thinking)),
    );
    return result;
  } catch (error) {
    await settle(
      output || thinking ? inputTokens + estimateTokens(output + thinking) : 0,
    );
    throw error;
  }
}

async function callModelProvider(
  options: Parameters<typeof callModel>[0],
): ReturnType<typeof callModel> {
  const provider = options.provider;
  if (
    provider.provider === "anthropic" ||
    (isOpenCodeProvider(provider) && isOpenCodeZenClaudeModel(provider.model))
  ) {
    return callAnthropic({ ...options, provider });
  }
  if (provider.provider === "ollama") {
    return callOllama({ ...options, provider });
  }
  if (provider.provider === "integration") {
    return callOpenAIResponses({
      ...options,
      label: provider.integration,
      url: provider.url,
      apiKey: await provider.accessToken(),
      model: provider.model,
      store: false,
    });
  }
  if (isOpenCodeProvider(provider) && isOpenCodeZenGPTModel(provider.model)) {
    return callOpenAIResponses({
      ...options,
      label: provider.provider,
      url:
        provider.provider === "opencode-go"
          ? "https://opencode.ai/inference/go/openai/v1/responses"
          : "https://opencode.ai/zen/v1/responses",
      apiKey: provider.apiKey,
      model: provider.model,
      sessionId: options.sessionId,
    });
  }
  if (isOpenCodeProvider(provider) && isOpenCodeZenTextOnlyModel(provider.model)) {
    const hasImages = options.messages.some((message) => message.images?.length);
    if (hasImages) {
      throw new Error(`${provider.model} does not support image input.`);
    }
  }
  return callOpenAICompatible({ ...options, provider });
}

function isOpenCodeProvider(provider: {
  provider: string;
}): provider is { provider: "opencode-zen" | "opencode-go" } {
  return provider.provider === "opencode-zen" || provider.provider === "opencode-go";
}

export function isOpenCodeZenClaudeModel(model: string): boolean {
  return model.toLowerCase().startsWith("claude-");
}

export function isOpenCodeZenGPTModel(model: string): boolean {
  return model.toLowerCase().startsWith("gpt-");
}

export function isOpenCodeZenTextOnlyModel(model: string): boolean {
  return model.toLowerCase().startsWith("glm-");
}
