import type { AgentResult } from "@vektorapp/agent";
import { acpUpdateReader } from "@vektorapp/agent/acp";
import type { AgentEvent } from "#agent/agent.ts";
import type { Services } from "#services/services.ts";
import { cancelChat, promptChat } from "./agents.ts";

export async function runChatOnRunner(
  services: Pick<Services, "authDb" | "fetch" | "identity" | "jobs">,
  options: {
    spaceId: string;
    userId: string;
    environmentId?: string;
    chatId: string;
    runner: string;
    agent: string;
    jobToken: string;
    text: string;
    preamble: string;
    signal: AbortSignal;
    onEvent: (event: AgentEvent) => void;
  },
): Promise<AgentResult> {
  const { runner, signal, onEvent } = options;
  const readUpdate = acpUpdateReader();
  let content = "";
  const { result } = await promptChat(services, {
    ...options,
    onUpdate(update) {
      const event = readUpdate(update);
      if (!event) return;
      if (event.type === "text") content += event.text;
      onEvent(event);
    },
    onScreen: (sessionId) =>
      onEvent({ type: "screen", sessionId, runner, task: options.text }),
  });

  const cancel = () => cancelChat(options);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const { stopReason, error } = await result;
    if (stopReason === "cancelled") throw new DOMException("Cancelled", "AbortError");
    if (stopReason === "error") throw new Error(error ?? "The remote agent failed.");
    return { content, stopReason, messages: [{ role: "assistant", content }] };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
