import type { AgentTool } from "@vektorapp/agent";
import { expectString } from "#agent/toolkit/arguments.ts";

/** An agent on a runner or node; `run` resolves with its answer to a task. */
export type RunnerAgent = {
  runner: string;
  agent: string;
  run(task: string): Promise<string>;
};

export const runRunnerAgent = ({ runner, agent, run }: RunnerAgent): AgentTool => ({
  name: "run_runner_agent",
  description:
    `Hand a task to your sub-agent "${agent}" on the machine "${runner}" and wait for its answer, which can take many minutes. ` +
    "Use it for work that needs that machine: its files, shell, programs or screen. " +
    "It sees none of this conversation, so the task must carry everything it needs. " +
    "It usually remembers its earlier tasks from this conversation, but starts afresh after a failure or a long pause. " +
    "It takes one task at a time.",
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
