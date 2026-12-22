import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const archiveBot: VektorTool = {
  name: "archive_bot",
  description:
    "Retire a bot you spawned: it keeps its channel and history, but takes no new messages and " +
    "leaves the sidebar. Restore it with restore_bot.",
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
      body: { archived: true },
    });
    return {
      botId,
      archived: true,
      note: "Its channel and history are kept; restore_bot brings it back.",
    };
  },
};
