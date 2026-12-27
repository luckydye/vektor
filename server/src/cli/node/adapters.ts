import { openAcpSession, spawnTransport } from "@vektorapp/agent/acp/process";
import type { Adapter } from "./types.ts";

export function commandAdapter(command: string[]): Adapter {
  return {
    open: ({ cwd, mcp, policy }) =>
      openAcpSession(spawnTransport(command, { cwd }), {
        cwd,
        mcpServers: [mcp],
        policy,
      }),
  };
}
