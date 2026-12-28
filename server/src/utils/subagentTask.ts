import type { AIChatMessage, ChatMessageRow } from "#api/client.ts";

type SubagentTask = NonNullable<AIChatMessage["task"]>;

/** The task that a `start_subagent` result says was started; null where it runs within the turn, without a thread. */
export function startedTaskIn(
  toolName: string | undefined,
  result: string,
): SubagentTask | null {
  if (toolName !== "start_subagent") return null;
  const started = JSON.parse(result) as SubagentTask | { id: string };
  return "threadId" in started ? started : null;
}

/** The task whose outcome a subagent reported in this message. */
export function reportedTaskIn({
  event,
}: ChatMessageRow["metadata"]): SubagentTask | null {
  return event?.source === "subagent" ? (event.data as SubagentTask) : null;
}
