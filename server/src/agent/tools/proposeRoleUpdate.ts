import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { botChannelOf } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { ChatSessionSummary } from "#core/types.ts";

export const proposeRoleUpdate: VektorTool = {
  name: "propose_role_update",
  description:
    "Propose a new version of your Bot Role text, for when a person contradicts, corrects or refines what it says " +
    "(a changed opinion, a new audience, a different tone). Nothing changes yet: the proposal is shown in the " +
    "channel with what changed, and an editor applies it. Give the complete new role text, not only the change, " +
    "and keep everything that still holds.",
  inputSchema: {
    type: "object",
    properties: {
      rolePrompt: {
        type: "string",
        description: "The complete role text as it should read once applied.",
      },
    },
    required: ["rolePrompt"],
  },
  available: (config) => botChannelOf(config) !== null,
  async run(args, config) {
    expectString(args, "rolePrompt");
    const { session } = await spaceRequest<{ session: ChatSessionSummary }>(
      config,
      `/chat/sessions/${encodeURIComponent(String(botChannelOf(config)))}`,
    );
    return {
      proposed: true,
      previous: session.rolePrompt,
      note: "Shown in the channel with what changed; your role text changes once an editor applies it. Meanwhile do what was asked in this conversation, and do not dwell on the proposal.",
    };
  },
};
