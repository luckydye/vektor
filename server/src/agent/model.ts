import { callAnthropic } from "#api/provider/anthropic.ts";
import { callOllama } from "#api/provider/ollama.ts";
import {
  callOpenAICompatible,
  callOpenAIResponses,
} from "#api/provider/openaiCompatible.ts";
import type { AIProvider, ChatMessage } from "#api/provider/types.ts";
import { ProviderHttpError, type ToolCallDelta } from "#api/provider/utils.ts";
import { estimateModelInput, estimateTokens } from "#db/space/aiUsage.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

export type SettleAITokens = (actualTokens?: number) => Promise<void>;

const PROVIDER_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

// Rate limited, overloaded or temporarily unavailable upstream.
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

const NETWORK_ERROR_CODES =
  /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|UND_ERR_)/;

const NETWORK_ERROR_MESSAGE =
  /network error|fetch failed|failed to fetch|connection (reset|refused|closed)/i;

function isNetworkError(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    if (current.name === "AbortError") return false;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_ERROR_CODES.test(code)) return true;
    if (NETWORK_ERROR_MESSAGE.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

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
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
  reserveAITokens: (inputTokens: number) => Promise<SettleAITokens>;
}): Promise<{ message: ChatMessage; finishReason: string }> {
  let output = "";
  let thinking = "";
  let sawToolCallDelta = false;
  const streamed = () => output.length > 0 || thinking.length > 0 || sawToolCallDelta;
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
    onToolCallDelta: async (delta: ToolCallDelta) => {
      sawToolCallDelta = true;
      await options.onToolCallDelta?.(delta);
    },
  };

  if (options.provider.provider === "integration") {
    return await callProviderWithRetry(trackedOptions, streamed);
  }

  const inputTokens = estimateModelInput(options.messages, options.tools);
  const settle = await options.reserveAITokens(inputTokens);
  try {
    const result = await callProviderWithRetry(trackedOptions, streamed);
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

async function callProviderWithRetry(
  options: Parameters<typeof callModel>[0],
  streamed: () => boolean,
): ReturnType<typeof callModel> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callModelProvider(options);
    } catch (error) {
      const transientHttp =
        error instanceof ProviderHttpError && TRANSIENT_HTTP_STATUSES.has(error.status);
      if (!transientHttp && !isNetworkError(error)) throw error;
      if (streamed()) throw error;
      if (attempt >= PROVIDER_RETRY_DELAYS_MS.length) {
        if (transientHttp) throw error;
        throw new Error(
          "The AI provider could not be reached after several attempts. Check the connection and try again.",
          { cause: error },
        );
      }
      await sleep(PROVIDER_RETRY_DELAYS_MS[attempt]!, options.signal);
    }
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
