import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { ChatSessionSummary, StoredChatMessage } from "#core/types.ts";

export const readChat: VektorTool = {
  name: "read_chat",
  description:
    "Read the latest messages of one of the user's chats or of a bot's channel or thread, oldest first. Tool calls are left out. Use the threadId from start_subagent or a subagent report to see a subagent's progress.",
  inputSchema: {
    type: "object",
    properties: {
      chatId: { type: "string", description: "Chat ID from a chat:<id> link" },
    },
    required: ["chatId"],
  },
  async run(args, config) {
    const path = `/chat/sessions/${encodeURIComponent(expectString(args, "chatId"))}`;
    const { session } = await spaceRequest<{ session: ChatSessionSummary }>(config, path);
    const { messages } = await spaceRequest<{ messages: StoredChatMessage[] }>(
      config,
      `${path}/messages`,
      { query: { limit: 200 } },
    );
    return {
      id: session.id,
      title: session.title,
      messages: messages
        .filter((message) => message.role !== "tool" && message.content.trim())
        .map(({ role, authorId, content, createdAt }) => ({
          role,
          ...(authorId ? { authorId } : {}),
          content,
          at: new Date(createdAt).toISOString(),
        })),
    };
  },
};
