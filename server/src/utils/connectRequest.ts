import type { AIChatMessage } from "#api/client.ts";

/** What a `connect_integration` result asks somebody to connect; null when it holds a link instead. */
export function connectRequestIn(
  toolName: string | undefined,
  result: string,
): NonNullable<AIChatMessage["connect"]> | null {
  if (toolName !== "connect_integration") return null;
  const { provider, label, userId } = JSON.parse(result) as {
    provider: string;
    label: string;
    userId?: string;
  };
  return userId ? { provider, label, userId } : null;
}
