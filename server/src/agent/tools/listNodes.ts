import { spaceRequest } from "#agent/toolkit/api.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { RunnerTarget } from "#runners/contract.ts";

export const listNodes: VektorTool = {
  name: "list_nodes",
  description:
    "List the machines and runners that can run agents for you, with the agents each offers and its " +
    "other capabilities: OS, working directory, session limit, and whether it runs jobs for the " +
    "whole space. Use a name as spawn_bot's node.",
  inputSchema: {
    type: "object",
    properties: {},
  },
  available: managesBots,
  async run(_args, config) {
    const { targets } = await spaceRequest<{ targets: RunnerTarget[] }>(
      config,
      "/available-runners",
      { query: { for: "agents" } },
    );
    return { targets };
  },
};
