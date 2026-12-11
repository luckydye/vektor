export const SERVER_APPS = [
  { id: "discord", label: "Discord bot" },
  { id: "slack", label: "Slack bot" },
] as const;

type ServerApp = (typeof SERVER_APPS)[number];

const DELEGATE_APP_LABELS: Record<string, string> = {
  agent: "Agent",
  mcp: "MCP client",
  workflow: "Workflow",
};

export interface Attribution {
  app: string;
  onBehalfOf?: { userId?: string; name: string };
}

export function appPrincipal(appId: string): string {
  return `app:${appId}`;
}

export function appOfPrincipal(principal: string): ServerApp | null {
  return SERVER_APPS.find((app) => appPrincipal(app.id) === principal) ?? null;
}

export function appLabel(appId: string): string {
  return (
    SERVER_APPS.find((app) => app.id === appId)?.label ??
    DELEGATE_APP_LABELS[appId] ??
    appId
  );
}
