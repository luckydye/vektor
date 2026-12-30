import type { AgentTool } from "@vektorapp/agent";
import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { ToolInputSchema, VektorTool } from "#agent/toolkit/tool.ts";

/** Resolves with what the decision means for the agent. */
export type AskApproval = (request: {
  action: string;
  details: string;
}) => Promise<string>;

const DESCRIPTION =
  "Ask a person in this conversation to approve one action before you perform it. Shows Approve and Deny buttons and " +
  "waits for a click, which can take minutes. Use it before irreversible or externally visible changes nobody has " +
  "asked for explicitly: merging, deploying, deleting or overwriting data, changing access, writing to a connected " +
  "service, or spending money. Not for read-only work. One approval covers exactly one action.";

const SCHEMA: ToolInputSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      maxLength: 300,
      description:
        "One imperative line naming the exact action, such as 'Merge !42 into main'.",
    },
    details: {
      type: "string",
      maxLength: 2000,
      description: "What will happen, why, and what cannot be undone. Keep it short.",
    },
  },
  required: ["action"],
};

export const requestApproval = (askApproval: AskApproval): AgentTool => ({
  name: "request_approval",
  description: DESCRIPTION,
  parameters: SCHEMA,
  run(args) {
    return askApproval({
      action: expectString(args, "action"),
      details: expectString(args, "details", { optional: true }) ?? "",
    });
  },
});

export const requestApprovalTool: VektorTool = {
  name: "request_approval",
  description: DESCRIPTION,
  inputSchema: SCHEMA,
  available: (config) => Boolean(config.chatSessionId),
  async run(args, config) {
    const sessionId = config.chatSessionId;
    if (!sessionId) throw new Error("No active chat session for approval.");
    const { result } = await spaceRequest<{ result: string }>(
      config,
      `/chat/sessions/${encodeURIComponent(sessionId)}/approvals`,
      {
        method: "PUT",
        body: {
          action: expectString(args, "action"),
          details: expectString(args, "details", { optional: true }) ?? "",
        },
      },
    );
    return result;
  },
};
