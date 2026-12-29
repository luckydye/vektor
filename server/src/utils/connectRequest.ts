import type { AIChatMessage } from "#api/client.ts";

function isConnectIntegrationTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return (
    toolName === "connect_integration" ||
    toolName.endsWith(" connect_integration") ||
    toolName.endsWith("__connect_integration") ||
    toolName.endsWith("/connect_integration")
  );
}

/** What a `connect_integration` result asks somebody to connect; null when it holds a link instead. */
export function connectRequestIn(
  toolName: string | undefined,
  result: string,
): NonNullable<AIChatMessage["connect"]> | null {
  if (!isConnectIntegrationTool(toolName)) return null;
  try {
    const { provider, label, userId } = JSON.parse(result) as {
      provider: string;
      label: string;
      userId?: string;
    };
    return userId ? { provider, label, userId } : null;
  } catch {
    return null;
  }
}
