import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const removeBot: VektorTool = {
  name: "remove_bot",
  description:
    "Remove a bot you spawned, with its channel, threads and temporary environment.",
  inputSchema: {
    type: "object",
    properties: {
      botId: { type: "string", description: "The bot's channel id." },
    },
    required: ["botId"],
  },
  available: managesBots,
  async run(args, config) {
    const botId = expectString(args, "botId");
    await spaceRequest(config, `/chat/sessions/${encodeURIComponent(botId)}`, {
      method: "DELETE",
    });
    return { botId, removed: true };
  },
};
