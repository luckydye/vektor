import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const sendBotMessage: VektorTool = {
  name: "send_bot_message",
  description:
    "Send a message to another bot's channel. It starts that bot's next turn and this returns at once; " +
    "use read_chat with the bot's id to read its reply. This is for bots, not people.",
  inputSchema: {
    type: "object",
    properties: {
      botId: {
        type: "string",
        description: "The bot's channel id, from list_bots.",
      },
      message: { type: "string", description: "What to tell the bot." },
    },
    required: ["botId", "message"],
  },
  available: managesBots,
  async run(args, config) {
    const botId = expectString(args, "botId");
    await spaceRequest(config, `/chat/sessions/${encodeURIComponent(botId)}/messages`, {
      method: "POST",
      body: { text: expectString(args, "message") },
    });
    return {
      botId,
      note: "Delivered; that bot answers it in its next turn, after any it is busy with. Use read_chat to read the reply.",
    };
  },
};
