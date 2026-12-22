import type { AcpToolKind, AcpUpdate } from "#agent-lib/acp/protocol.ts";
import type { AgentEvent } from "#agent-lib/events.ts";

const TOOL_KINDS: Record<string, AcpToolKind> = {
  bash: "execute",
  javascript: "execute",
  get: "read",
  read: "read",
  list: "read",
  search: "search",
  find: "search",
  create: "edit",
  update: "edit",
  write: "edit",
  edit: "edit",
  delete: "delete",
  remove: "delete",
  upload: "fetch",
  fetch: "fetch",
  download: "fetch",
};

/** Goes by the verb a tool's name starts with. */
export function toolKind(toolName: string): AcpToolKind {
  return TOOL_KINDS[toolName.split("_")[0]] ?? "other";
}

export function toAcpUpdate(event: AgentEvent): AcpUpdate {
  switch (event.type) {
    case "text":
      return {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: event.text },
      };
    case "thinking":
      return {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: event.text },
      };
    case "status":
      return {
        sessionUpdate: "plan",
        entries: [{ content: event.text, priority: "medium", status: "in_progress" }],
      };
    case "tool_call":
      return {
        sessionUpdate: "tool_call",
        toolCallId: event.toolCallId,
        title: event.toolName,
        kind: toolKind(event.toolName),
        status: "in_progress",
        rawInput: parseArguments(event.toolArguments),
      };
    case "tool_result":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        status: event.isError ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: event.content } }],
      };
  }
}

/** A model can write arguments that are not JSON; the tool call then fails, but is still shown. */
function parseArguments(toolArguments: string): unknown {
  try {
    return JSON.parse(toolArguments);
  } catch {
    return {};
  }
}

/** Reads one session's updates; it remembers the tool calls, as their results only carry an id. */
export function acpUpdateReader(): (update: AcpUpdate) => AgentEvent | null {
  const toolNames = new Map<string, string>();
  return (update) => {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return null;
        const type = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
        return { type, text: update.content.text };
      }
      case "plan": {
        const [first] = update.entries;
        return first ? { type: "status", text: first.content } : null;
      }
      case "tool_call": {
        const { toolCallId, title: toolName, rawInput } = update;
        toolNames.set(toolCallId, toolName);
        const toolArguments = JSON.stringify(rawInput ?? {});
        return { type: "tool_call", toolCallId, toolName, toolArguments };
      }
      case "tool_call_update": {
        const { toolCallId, status, content } = update;
        if (status !== "completed" && status !== "failed") return null;
        return {
          type: "tool_result",
          toolCallId,
          toolName: toolNames.get(toolCallId) ?? "",
          content: contentText(content ?? []),
          isError: status === "failed",
        };
      }
      default:
        return null;
    }
  };
}

type ToolContent = NonNullable<
  Extract<AcpUpdate, { sessionUpdate: "tool_call_update" }>["content"]
>;

function contentText(content: ToolContent): string {
  return content
    .map((block) => {
      if (block.type === "diff") return `Edited ${block.path}`;
      return block.type === "content" && block.content.type === "text"
        ? block.content.text
        : "";
    })
    .filter(Boolean)
    .join("\n");
}
