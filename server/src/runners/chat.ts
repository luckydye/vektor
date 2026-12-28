import { acpUpdateReader } from "@vektorapp/agent/acp";
import type { AgentEvent } from "#agent/agent.ts";
import type { NewChatMessage, StoredChatSession } from "#core/types.ts";
import type { Services } from "#services/services.ts";
import { withChatAgent } from "./agents.ts";

/** Has an agent on a runner answer a chat; resolves with the rows that `onRows` did not get. */
export function runMachineTurn(
  services: Pick<Services, "fetch" | "jobs">,
  options: {
    session: StoredChatSession;
    channel: StoredChatSession;
    ownerId: string;
    jobToken: string;
    /** `first` is for an agent that knows nothing of the chat yet. */
    prompt: { first: string; next: string };
    signal: AbortSignal;
    onEvent: (event: AgentEvent) => void;
    onRows: (rows: NewChatMessage[]) => void;
  },
): Promise<NewChatMessage[]> {
  const { session, channel, ownerId, jobToken, signal, onEvent, onRows } = options;
  const request = {
    spaceId: session.spaceId,
    chatId: session.id,
    userId: ownerId,
    privateTo: session.visibility === "private" ? ownerId : null,
    environmentId: channel.managedBy ? undefined : channel.id,
    jobToken,
    signal,
  };
  return withChatAgent(services, request, async ({ runner, agent, isNew, prompt }) => {
    onEvent({ type: "status", text: `Working on ${runner} with ${agent}` });
    const readUpdate = acpUpdateReader();
    let text = "";
    const takeText = (): NewChatMessage[] => {
      const content = text;
      text = "";
      return content.trim() ? [{ role: "assistant", content }] : [];
    };

    const { stopReason, error } = await prompt(
      isNew ? options.prompt.first : options.prompt.next,
      {
        onUpdate(update) {
          const event = readUpdate(update);
          if (!event) return;
          onEvent(event);
          if (event.type === "text") {
            text += event.text;
          } else if (event.type === "tool_call") {
            const { toolCallId: id, toolName: name, toolArguments } = event;
            const call = {
              id,
              type: "function" as const,
              function: { name, arguments: toolArguments },
            };
            onRows([
              ...takeText(),
              { role: "assistant", content: "", metadata: { tool_calls: [call] } },
            ]);
          } else if (event.type === "tool_result") {
            const { toolCallId, toolName, content, isError } = event;
            onRows([
              ...takeText(),
              {
                role: "tool",
                content,
                metadata: {
                  tool_call_id: toolCallId,
                  toolName,
                  ...(isError ? { isError } : {}),
                },
              },
            ]);
          }
        },
        onScreen: (sessionId) =>
          onEvent({ type: "screen", sessionId, runner, task: session.title }),
      },
    );
    if (stopReason === "cancelled") throw new DOMException("Cancelled", "AbortError");
    const rest = takeText();
    if (stopReason === "error") {
      onRows(rest);
      throw new Error(error ?? "The agent on the machine failed.");
    }
    return rest.length ? rest : [{ role: "assistant", content: "(no output)" }];
  });
}
