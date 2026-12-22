/** The parts of the Agent Client Protocol used here; see agentclientprotocol.com. */
export type AcpContent =
  | { type: "text"; text: string }
  | { type: "audio"; mimeType: string; data: string };

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "search"
  | "execute"
  | "fetch"
  | "other";

export type AcpUpdate =
  | { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk"; content: AcpContent }
  | {
      sessionUpdate: "plan";
      entries: Array<{ content: string; priority: string; status: string }>;
    }
  | {
      sessionUpdate: "tool_call";
      toolCallId: string;
      title: string;
      kind?: AcpToolKind;
      status?: string;
      rawInput?: unknown;
    }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      status?: string | null;
      content?: Array<
        | { type: "content"; content: AcpContent }
        | { type: "diff"; path: string; newText: string }
      > | null;
    };

/** How a prompt ended when nothing went wrong; a failed one throws. */
export type AcpTurnEnd = "end_turn" | "cancelled";

/** Running into a token or request limit ends the turn like any other. */
export function turnEnd(stopReason: unknown): AcpTurnEnd {
  if (stopReason === "refusal") throw new Error("The agent refused the task.");
  return stopReason === "cancelled" ? "cancelled" : "end_turn";
}

export const INTERNAL_ERROR = -32603;

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
