export type OpenCodeProvider = {
  /** Pay-as-you-go, or the Go subscription; one API, told apart by its path. */
  provider: "opencode" | "opencode-go";
  apiKey: string;
  model: string;
};

export function isOpenCodeProvider(provider: {
  provider: string;
}): provider is { provider: OpenCodeProvider["provider"] } {
  return provider.provider === "opencode" || provider.provider === "opencode-go";
}

export function openCodeUrl(
  provider: OpenCodeProvider["provider"],
  path: "openai/v1/chat/completions" | "openai/v1/responses" | "anthropic/v1/messages",
): string {
  const base = "https://opencode.ai/inference";
  return `${provider === "opencode-go" ? `${base}/go` : base}/${path}`;
}

/** Go refuses requests without a session; one outside any conversation is a session of its own. */
export function openCodeHeaders(
  sessionId: string = crypto.randomUUID(),
): Record<string, string> {
  return { "User-Agent": "vektor", "x-opencode-session": sessionId };
}
