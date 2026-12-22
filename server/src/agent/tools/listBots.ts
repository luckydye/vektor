import { spaceRequest } from "#agent/toolkit/api.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { ChatSessionSummary } from "#core/types.ts";

export const listBots: VektorTool = {
  name: "list_bots",
  description:
    "List this space's bots and their channels. Use a bot's id with read_chat and send_bot_message. " +
    "Archived bots are left out unless includeArchived is true.",
  inputSchema: {
    type: "object",
    properties: {
      includeArchived: {
        type: "boolean",
        description: "Also list archived bots, which take no new messages.",
      },
    },
  },
  available: managesBots,
  async run(args, config) {
    const { sessions } = await spaceRequest<{ sessions: ChatSessionSummary[] }>(
      config,
      "/chat/sessions",
    );
    return {
      bots: sessions
        .filter((session) => args.includeArchived === true || !session.archived)
        .map(({ id, title, access, managedBy, archived }) => ({
          id,
          title,
          access,
          managedBy,
          archived,
        })),
    };
  },
};
