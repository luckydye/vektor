import { spaceRequest } from "#agent/toolkit/api.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const listAgentTriggers: VektorTool = {
  name: "list_agent_triggers",
  description: "List the current user's agent triggers with their time or topic.",
  inputSchema: { type: "object", properties: {} },
  run: (_args, config) => spaceRequest(config, "/agent-triggers"),
};
