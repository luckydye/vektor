import type { AgentEvent } from "#agent/agent.ts";
import type { RunnerAgent } from "#agent/tools/runRunnerAgent.ts";
import type { Services } from "#services/services.ts";
import { promptChat } from "./agents.ts";

/** The runner agent of a chat, as a sub-agent its bot can hand tasks to. */
export function chatRunnerAgent(
  services: Pick<Services, "authDb" | "fetch" | "identity" | "jobs">,
  options: {
    spaceId: string;
    userId: string;
    environmentId?: string;
    chatId: string;
    runner: string;
    agent: string;
    jobToken: string;
    signal: AbortSignal;
    onEvent: (event: AgentEvent) => void;
  },
): RunnerAgent {
  const { runner, agent, onEvent } = options;
  return {
    runner,
    agent,
    async run(task) {
      let answer = "";
      const { stopReason, error } = await promptChat(services, {
        ...options,
        text: task,
        onUpdate(update) {
          if (update.sessionUpdate === "tool_call") {
            onEvent({ type: "status", text: `${agent}: ${update.title}` });
          } else if (
            update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text"
          ) {
            answer += update.content.text;
          }
        },
        onScreen: (sessionId) => onEvent({ type: "screen", sessionId, runner, task }),
      });
      if (stopReason === "cancelled") throw new DOMException("Cancelled", "AbortError");
      if (stopReason === "error") throw new Error(error ?? "The runner agent failed.");
      return answer || "(no output)";
    },
  };
}
