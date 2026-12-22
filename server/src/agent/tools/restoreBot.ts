import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const restoreBot: VektorTool = {
  name: "restore_bot",
  description: "Restore a bot you archived, so it takes messages again.",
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
      method: "PATCH",
      body: { archived: false },
    });
    return { botId, archived: false };
  },
};
