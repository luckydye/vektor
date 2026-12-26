import { acpUpdateReader } from "@vektorapp/agent/acp";
import type { AgentEvent } from "#agent/agent.ts";
import type { RunnerAgent } from "#agent/tools/runRunnerAgent.ts";
import { agentTranscript, openThread } from "#chat/threads.ts";
import type { StoredChatSession } from "#core/types.ts";
import type { Services } from "#services/services.ts";
import { withChatAgent } from "./agents.ts";

/** Lets a chat's bot hand tasks to an agent on a runner, whose work shows in a thread. */
export function chatRunnerAgent(
  services: Pick<Services, "fetch" | "jobs">,
  options: {
    spaceId: string;
    userId: string;
    privateTo: string | null;
    session: StoredChatSession;
    channel: StoredChatSession;
    /** The message being answered, in `session`; the thread belongs to it. */
    rootSeq: number;
    jobToken: string;
    signal: AbortSignal;
    onEvent: (event: AgentEvent) => void;
  },
): RunnerAgent {
  const { session, channel, rootSeq, userId, onEvent } = options;
  const request = {
    spaceId: options.spaceId,
    chatId: session.id,
    userId,
    privateTo: options.privateTo,
    environmentId: channel.managedBy ? undefined : channel.id,
    jobToken: options.jobToken,
    signal: options.signal,
  };
  return (task) =>
    withChatAgent(services, request, async ({ runner, agent, prompt }) => {
      const title = `${agent} on ${runner}`;
      const { source } = session;
      const thread = await openThread({ channel, rootSeq, title, source, userId });
      const transcript = agentTranscript(thread, agent, task);
      onEvent({ type: "thread", sessionId: thread.id, title });

      const readUpdate = acpUpdateReader();
      let answer = "";
      const result = await prompt(task, {
        onUpdate(update) {
          const event = readUpdate(update);
          if (!event) return;
          if (event.type === "text") answer += event.text;
          transcript.add(event);
        },
        onScreen: (sessionId) => onEvent({ type: "screen", sessionId, runner, task }),
      });
      await transcript.finish(result);
      if (result.stopReason === "cancelled") {
        throw new DOMException("Cancelled", "AbortError");
      }
      if (result.stopReason === "error") {
        throw new Error(result.error ?? "The runner agent failed.");
      }
      return answer || "(no output)";
    });
}
