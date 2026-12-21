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

export type AIProvider = InstanceAIProvider | IntegrationAIProvider;

export type InstanceAIProvider =
  | { provider: "anthropic"; apiKey: string; model: string }
  | { provider: "openai"; apiKey: string; model: string }
  | { provider: "openrouter"; apiKey: string; model: string }
  | { provider: "opencode-zen"; apiKey: string; model: string }
  | { provider: "opencode-go"; apiKey: string; model: string }
  | { provider: "ollama"; baseUrl: string; model: string };

export type IntegrationAIProvider = {
  provider: "integration";
  integration: string;
  format: "openai-responses";
  url: string;
  accessToken: () => Promise<string>;
  model: string;
};
