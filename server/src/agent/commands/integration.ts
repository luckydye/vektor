import { defineCommand } from "just-bash";
import type { AgentHost } from "#agent/core.ts";
import type { IntegrationAgentCommand } from "#agent/integrations.ts";

export function integrationCommand(
  command: IntegrationAgentCommand,
  options: { host: AgentHost; spaceId: string; userId: string | null },
) {
  return defineCommand(command.name, async (args) =>
    options.host.runIntegrationCommand({
      command,
      spaceId: options.spaceId,
      userId: options.userId,
      args,
    }),
  );
}
