import type { AgentTool } from "@vektorapp/agent";
import { expectString } from "#agent/toolkit/arguments.ts";

/** Resolves with what the decision means for the agent. */
export type AskApproval = (request: {
  action: string;
  details: string;
}) => Promise<string>;

export const requestApproval = (askApproval: AskApproval): AgentTool => ({
  name: "request_approval",
  description:
    "Ask a person in this conversation to approve one action before you perform it. Shows Approve and Deny buttons and " +
    "waits for a click, which can take minutes. Use it before irreversible or externally visible changes nobody has " +
    "asked for explicitly: merging, deploying, deleting or overwriting data, changing access, writing to a connected " +
    "service, or spending money. Not for read-only work. One approval covers exactly one action.",
  parameters: {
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
  },
  run(args) {
    return askApproval({
      action: expectString(args, "action"),
      details: expectString(args, "details", { optional: true }) ?? "",
    });
  },
});
