import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { managesBots } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { ChatSessionSummary } from "#core/types.ts";

export const spawnBot: VektorTool = {
  name: "spawn_bot",
  description:
    "Spawn a bot with its own channel and environment. Give it a name and role, and optionally " +
    "a task to start now. It gets your runner agent, if you have one, unless you pass another node from list_nodes. " +
    "Archive it with archive_bot when it is done, or remove_bot to delete it.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "The bot's name, shown in its channel.",
      },
      rolePrompt: {
        type: "string",
        description:
          "The bot's complete role and instructions. Give it everything it needs; it starts with none of this conversation.",
      },
      task: {
        type: "string",
        description: "What to ask it to do now. Omit to message it later.",
      },
      node: {
        type: "string",
        description:
          "Name of the machine its runner agent works on, from list_nodes. Defaults to that of yours.",
      },
      nodeAgent: {
        type: "string",
        description: "The agent on that machine it can hand tasks to. Required with node.",
      },
    },
    required: ["name"],
  },
  available: managesBots,
  async run(args, config) {
    const { bot } = await spaceRequest<{ bot: ChatSessionSummary }>(
      config,
      "/chat/sessions",
      {
        method: "POST",
        body: {
          name: expectString(args, "name"),
          rolePrompt: expectString(args, "rolePrompt", { optional: true }),
          task: expectString(args, "task", { optional: true }),
          node: expectString(args, "node", { optional: true }),
          nodeAgent: expectString(args, "nodeAgent", { optional: true }),
        },
      },
    );
    return {
      botId: bot.id,
      name: bot.title,
      node: bot.node,
      nodeAgent: bot.nodeAgent,
      note: "Started; give it a task with send_bot_message or wait for the one it has, then archive_bot when done.",
    };
  },
};
