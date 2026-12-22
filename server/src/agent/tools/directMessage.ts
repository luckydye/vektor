import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { botChannelOf } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const directMessage: VektorTool = {
  name: "direct_message",
  description:
    "Send a direct message to the person who owns you, through this space's Discord bot. " +
    "Use it to reach them outside the conversation, such as when a long task finishes or a schedule fires. " +
    "The DM starts with your bot name.",
  inputSchema: {
    type: "object",
    properties: {
      message: {
        type: "string",
        description: "What to tell the person.",
      },
    },
    required: ["message"],
  },
  available: (config) => botChannelOf(config) !== null,
  async run(args, config) {
    await spaceRequest(
      config,
      `/chat/sessions/${encodeURIComponent(String(botChannelOf(config)))}/direct-message`,
      { method: "POST", body: { text: expectString(args, "message") } },
    );
    return {
      sent: true,
      note: "Delivered to the person who owns you as a Discord direct message.",
    };
  },
};
