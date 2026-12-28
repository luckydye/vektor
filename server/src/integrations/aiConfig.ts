import type {
  AIProvider,
  InstanceAIProvider,
  IntegrationAIProvider,
} from "@vektorapp/agent";

export function getAIProvider(): InstanceAIProvider {
  const provider = process.env.VEKTOR_AI_PROVIDER?.trim();
  const model = process.env.VEKTOR_AI_MODEL?.trim();
  if (!provider || !model) {
    throw new Error("AI provider is not configured for this instance.");
  }
  if (provider === "workers-ai") return { provider, model };
  if (provider === "ollama") {
    const baseUrl = process.env.VEKTOR_AI_BASE_URL?.trim().replace(/\/+$/, "");
    if (!baseUrl) throw new Error("VEKTOR_AI_BASE_URL is required for Ollama.");
    return { provider, model, baseUrl };
  }
  if (
    provider === "anthropic" ||
    provider === "openai" ||
    provider === "openrouter" ||
    provider === "hetzner" ||
    provider === "cloudflare" ||
    provider === "opencode" ||
    provider === "opencode-go"
  ) {
    const apiKey = process.env.VEKTOR_AI_API_KEY?.trim();
    if (!apiKey) throw new Error("VEKTOR_AI_API_KEY is required for this AI provider.");
    if (provider !== "cloudflare") return { provider, model, apiKey };
    const accountId = process.env.VEKTOR_AI_ACCOUNT_ID?.trim();
    if (!accountId) throw new Error("VEKTOR_AI_ACCOUNT_ID is required for Cloudflare.");
    return { provider, model, apiKey, accountId };
  }
  throw new Error(`Unknown VEKTOR_AI_PROVIDER: ${provider}`);
}

export type ImageProvider =
  | IntegrationAIProvider
  | { provider: "openai"; apiKey: string; model: string; baseUrl: string }
  | { provider: "cloudflare"; apiKey: string; model: string; accountId: string };

/** A user's own ChatGPT account draws its images; everyone else uses the instance's provider, if it has one. */
export function getImageProvider(chat: AIProvider): ImageProvider | null {
  if (chat.provider === "integration" && chat.integration === "chatgpt") return chat;

  const provider = process.env.VEKTOR_IMAGE_PROVIDER?.trim();
  if (!provider) return null;
  if (provider !== "openai" && provider !== "cloudflare") {
    throw new Error(`Unknown VEKTOR_IMAGE_PROVIDER: ${provider}`);
  }
  const model = process.env.VEKTOR_IMAGE_MODEL?.trim();
  const apiKey = process.env.VEKTOR_IMAGE_API_KEY?.trim();
  if (!model || !apiKey) {
    throw new Error(
      "VEKTOR_IMAGE_PROVIDER needs VEKTOR_IMAGE_MODEL and VEKTOR_IMAGE_API_KEY.",
    );
  }
  if (provider === "openai") {
    const baseUrl = process.env.VEKTOR_IMAGE_BASE_URL?.trim().replace(/\/+$/, "");
    return { provider, model, apiKey, baseUrl: baseUrl || "https://api.openai.com/v1" };
  }
  const accountId = process.env.VEKTOR_IMAGE_ACCOUNT_ID?.trim();
  if (!accountId) throw new Error("VEKTOR_IMAGE_ACCOUNT_ID is required for Cloudflare.");
  return { provider, model, apiKey, accountId };
}

export function maxWeeklyAITokens(): number | null {
  const raw = process.env.VEKTOR_AI_WEEKLY_MAX_TOKENS;
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("VEKTOR_AI_WEEKLY_MAX_TOKENS must be a positive integer.");
  }
  return value;
}
