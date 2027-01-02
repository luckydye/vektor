import type { AgentTool } from "@vektorapp/agent";
import { expectString } from "#agent/toolkit/arguments.ts";

export type SubagentCall =
  | { action: "start"; title: string; task: string; onRunner: boolean; wait: boolean }
  | { action: "message"; threadId: string; message: string; wait: boolean }
  | { action: "stop"; threadId: string };

/** Manages the subagents a chat has working in threads of their own. */
export type SubagentThreads = (call: SubagentCall) => Promise<unknown>;

const threadId = {
  type: "string",
  description: "The subagent's threadId, from start_subagent.",
};

const wait = {
  type: "boolean",
  description:
    "Wait for the result and return it here, instead of being woken by it later. That can take many minutes, " +
    "in which you do nothing else and nobody here gets an answer, so use it only when you need the result to go on. Default false.",
};

/** Holds a result as long as the chat lets it get. */
const MAX_RESULT_CHARS = 40_000;

export const subagentTools = (subagents: SubagentThreads): AgentTool[] => [
  {
    name: "start_subagent",
    description:
      "Start a subagent on a self-contained task and return at once, unless you set wait. It works in the background in its own thread, " +
      "beside this conversation and any other subagents, and the people here can open that thread. " +
      "Its result arrives here later as a message that wakes you, so do not wait or poll for it. " +
      "It has your tools but sees none of this conversation, so the task must carry everything it needs.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Names the task for the people in this chat, in a few words.",
        },
        task: { type: "string", description: "Complete instructions for the subagent." },
        onRunner: {
          type: "boolean",
          description:
            "Run it on one of the space's nodes or other runners, for work that needs a real computer: its files, shell, programs or screen. " +
            "On a node with a desktop, its screen is shown live in the chat and the people there can watch and use it. " +
            "The runner is picked for you and stays the same for later messages. It cannot use anybody's connected accounts there. Default false: it runs on the Vektor server, like you.",
        },
        wait,
      },
      required: ["title", "task"],
    },
    maxResultChars: MAX_RESULT_CHARS,
    run: (args) =>
      subagents({
        action: "start",
        title: expectString(args, "title"),
        task: expectString(args, "task"),
        onRunner: args.onRunner === true,
        wait: args.wait === true,
      }),
  },
  {
    name: "message_subagent",
    description:
      "Send a subagent of this conversation more instructions or an answer it needs. It remembers its work so far. " +
      "One that is busy reads the message when it is done; its new result arrives here like the first.",
    parameters: {
      type: "object",
      properties: { threadId, message: { type: "string" }, wait },
      required: ["threadId", "message"],
    },
    maxResultChars: MAX_RESULT_CHARS,
    run: (args) =>
      subagents({
        action: "message",
        threadId: expectString(args, "threadId"),
        message: expectString(args, "message"),
        wait: args.wait === true,
      }),
  },
  {
    name: "stop_subagent",
    description: "Stop what a subagent of this conversation is working on.",
    parameters: {
      type: "object",
      properties: { threadId },
      required: ["threadId"],
    },
    run: (args) =>
      subagents({ action: "stop", threadId: expectString(args, "threadId") }),
  },
];
