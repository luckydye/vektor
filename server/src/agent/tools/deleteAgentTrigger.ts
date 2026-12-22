import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const deleteAgentTrigger: VektorTool = {
  name: "delete_agent_trigger",
  description: "Delete an agent trigger.",
  inputSchema: {
    type: "object",
    properties: { triggerId: { type: "string" } },
    required: ["triggerId"],
  },
  run: (args, config) =>
    spaceRequest(
      config,
      `/agent-triggers/${encodeURIComponent(expectString(args, "triggerId"))}`,
      { method: "DELETE" },
    ),
};
