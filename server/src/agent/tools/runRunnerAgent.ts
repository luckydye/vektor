import type { AgentTool } from "@vektorapp/agent";
import { expectString } from "#agent/toolkit/arguments.ts";

/** Resolves with the answer of an agent on one of the space's runners. */
export type RunnerAgent = (task: string) => Promise<string>;

export const runRunnerAgent = (run: RunnerAgent): AgentTool => ({
  name: "run_runner_agent",
  description:
    "Hand a task to a sub-agent on one of the space's machines and wait for its answer, which can take many minutes. " +
    "Use it for work that needs a real machine: its files, shell, programs or screen. The machine is picked for you. " +
    "It sees none of this conversation, so the task must carry everything it needs. " +
    "It usually remembers its earlier tasks from this conversation, but starts afresh, maybe on another machine, " +
    "after a failure or a long pause. It takes one task at a time.",
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "Complete instructions for the sub-agent.",
      },
    },
    required: ["task"],
  },
  maxResultChars: 20_000,
  run: (args) => run(expectString(args, "task")),
});
