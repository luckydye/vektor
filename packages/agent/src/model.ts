import { callAnthropic, proxyToAnthropic } from "./providers/anthropic.ts";
import { callOllama, proxyToOllama } from "./providers/ollama.ts";
import {
  callOpenAICompatible,
  callOpenAIResponses,
  proxyToOpenAICompatible,
} from "./providers/openai.ts";
import { ProviderHttpError, type ToolCallDelta } from "./providers/stream.ts";
import { estimateModelInput, estimateTokens } from "./tokens.ts";
import type {
  AgentFetch,
  AIProvider,
  ChatMessage,
  InstanceAIProvider,
  ModelReply,
  ToolDefinition,
} from "./types.ts";

/** Called once the real size of a request is known; zero when nothing was used. */
export type SettleTokens = (actualTokens?: number) => Promise<void>;

/** Asks for the tokens a request is about to use; throws to refuse the request. */
export type ReserveTokens = (inputTokens: number) => Promise<SettleTokens>;

export type ModelCall = {
  fetch: AgentFetch;
  provider: AIProvider;
  sessionId?: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  onThinking?: (text: string) => void | Promise<void>;
  onToolCallDelta?: (delta: ToolCallDelta) => void | Promise<void>;
  /** Told why and for how long a request waits before it is repeated. */
  onStatus?: (text: string) => void | Promise<void>;
  /** Not asked for an `integration` provider, whose usage belongs to the connected account. */
  reserveTokens?: ReserveTokens;
};

const PROVIDER_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

// Limits are often counted per minute, so these go on for longer.
const RATE_LIMIT_DELAYS_MS = [...PROVIDER_RETRY_DELAYS_MS, 30_000, 60_000, 60_000];

// A provider that asks for more than this fails the request instead.
const MAX_RETRY_WAIT_MS = 5 * 60_000;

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

/** One model request, repeated while the provider is unreachable and nothing has been streamed yet. */
export async function callModel(options: ModelCall): Promise<ModelReply> {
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

  if (options.provider.provider === "integration" || !options.reserveTokens) {
    return await callProviderWithRetry(trackedOptions, streamed);
  }

  const inputTokens = estimateModelInput(options.messages, options.tools);
  const settle = await options.reserveTokens(inputTokens);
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
  options: ModelCall,
  streamed: () => boolean,
): Promise<ModelReply> {
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await callModelProvider(options);
    } catch (error) {
      const http =
        error instanceof ProviderHttpError && TRANSIENT_HTTP_STATUSES.has(error.status)
          ? error
          : undefined;
      if (!http && !isNetworkError(error)) throw error;
      if (streamed()) throw error;

      const rateLimited = http?.status === 429;
      const delays = rateLimited ? RATE_LIMIT_DELAYS_MS : PROVIDER_RETRY_DELAYS_MS;
      const delay = Math.max(delays[attempt] ?? 0, http?.retryAfterMs ?? 0);
      if (http?.retryAfterMs && waited + delay > MAX_RETRY_WAIT_MS) {
        throw new Error(
          `${http.label} ${rateLimited ? "is limiting requests" : "is unavailable"}. Try again in ${formatWait(http.retryAfterMs)}.`,
          { cause: error },
        );
      }
      if (attempt >= delays.length) {
        if (http) throw error;
        throw new Error(
          "The AI provider could not be reached after several attempts. Check the connection and try again.",
          { cause: error },
        );
      }
      await options.onStatus?.(
        `${http?.label ?? "The AI provider"} ${rateLimited ? "is limiting requests" : "is unavailable"}, trying again in ${formatWait(delay)}.`,
      );
      await sleep(delay, options.signal);
      waited += delay;
    }
  }
}

function formatWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.ceil(minutes / 60)} hours`;
}

async function callModelProvider(options: ModelCall): Promise<ModelReply> {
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

function isOpenCodeZenClaudeModel(model: string): boolean {
  return model.toLowerCase().startsWith("claude-");
}

function isOpenCodeZenGPTModel(model: string): boolean {
  return model.toLowerCase().startsWith("gpt-");
}

function isOpenCodeZenTextOnlyModel(model: string): boolean {
  return model.toLowerCase().startsWith("glm-");
}

/** Answers an OpenAI-shaped chat completion with the given provider, streaming when `body.stream` is set. */
export function proxyChatCompletion(options: {
  fetch: AgentFetch;
  provider: InstanceAIProvider;
  body: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<Response> {
  const { fetch, provider, body, signal } = options;
  if (provider.provider === "anthropic") {
    return proxyToAnthropic(fetch, provider.apiKey, provider.model, body, signal);
  }
  if (provider.provider === "ollama") {
    return proxyToOllama(fetch, provider.baseUrl, provider.model, body, signal);
  }
  return proxyToOpenAICompatible(fetch, provider, body, signal);
}
