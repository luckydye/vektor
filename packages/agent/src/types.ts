export type ChatImage = {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  data: string;
};

export type ChatImageAttachment = {
  key: string;
  mediaType: ChatImage["mediaType"];
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  thinking?: string | null;
  images?: ChatImage[];
  imageAttachments?: ChatImageAttachment[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
};

/** One request to a model provider or, from the workspace, to the web. The host decides what is reachable. */
export type AgentFetch = (
  url: string,
  init: RequestInit & { method: string },
) => Promise<Response>;

/** What the model is told about a tool. */
export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: object };
};

export type ModelReply = { message: ChatMessage; finishReason: string };

export type AIProvider = InstanceAIProvider | IntegrationAIProvider;

export type InstanceAIProvider =
  | { provider: "anthropic"; apiKey: string; model: string }
  | { provider: "openai"; apiKey: string; model: string }
  | { provider: "openrouter"; apiKey: string; model: string }
  | { provider: "hetzner"; apiKey: string; model: string }
  | { provider: "opencode"; apiKey: string; model: string }
  | { provider: "opencode-go"; apiKey: string; model: string }
  | { provider: "cloudflare"; apiKey: string; model: string; accountId: string }
  | { provider: "ollama"; baseUrl: string; model: string }
  /** Reached through the `fetch` it is called with, which holds the access. */
  | { provider: "workers-ai"; model: string };

/** An account the user connected, reached with a short-lived token. */
export type IntegrationAIProvider = {
  provider: "integration";
  integration: string;
  format: "openai-responses";
  url: string;
  accessToken: () => Promise<string>;
  model: string;
};
