import { isToolImage, type WorkspaceOptions } from "@vektorapp/agent";
import { htmlTableToCsvCommand, htmlToCsvCommand } from "#agent/commands/htmlToCsv.ts";
import { integrationCommand } from "#agent/commands/integration.ts";
import { vektorCommand } from "#agent/commands/vektor.ts";
import type { AgentHost } from "#agent/host.ts";
import type { IntegrationAgentCommand } from "#agent/integrations.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { toolWorkspace } from "#agent/toolkit/workspace.ts";
import { callTool } from "#agent/tools/index.ts";
import { getNativeExec } from "#platform/bun/native.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

/** What Vektor adds to an agent's shell and scripts. They read `configRef` on every call, as it outlives a turn. */
export function vektorWorkspace(
  configRef: { current: ToolConfig },
  options: {
    fetch: SafeFetch;
    host: AgentHost;
    userId: string | null;
    integrationCommands: IntegrationAgentCommand[];
  },
): WorkspaceOptions {
  const { spaceId } = configRef.current;
  return {
    fetch: options.fetch,
    commands: [
      htmlToCsvCommand,
      htmlTableToCsvCommand,
      vektorCommand(configRef),
      ...options.integrationCommands.map((command) =>
        integrationCommand(command, { ...options, spaceId }),
      ),
    ],
    javascript: {
      vm: getNativeExec,
      functions: (bash) => ({
        vektor: async (name, args) => {
          const result = await callTool(
            configRef.current,
            String(name),
            args ?? {},
            toolWorkspace(bash.fs, () => bash.getCwd()),
          );
          if (!isToolImage(result)) return result;
          const { kind, key, description, meta } = result;
          return { kind, key, description, ...(meta === undefined ? {} : { meta }) };
        },
      }),
    },
  };
}
