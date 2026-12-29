import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpProcessSession, McpServer } from "#agent-lib/acp/process.ts";
import type { AcpTurnEnd, AcpUpdate } from "#agent-lib/acp/protocol.ts";

type ClaudeContentBlock =
  | { type: "text"; text?: string }
  | { type: "thinking"; thinking?: string }
  | { type: "tool_use"; id?: string; name?: string; input?: unknown }
  | {
      type: "tool_result";
      tool_use_id?: string;
      content?: string | Array<{ type?: string; text?: string }>;
      is_error?: boolean;
    };

type ClaudeStreamMessage = {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  message?: {
    content?: ClaudeContentBlock[];
  };
};

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

const LOCAL_CLAUDE_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
];

/**
 * Runs Claude Code (`claude -p --input-format stream-json --output-format stream-json`)
 * behind the same `AcpProcessSession` surface as ACP agents.
 */
export function openClaudeSession(
  binary: string,
  options: {
    cwd: string;
    mcpServers: McpServer[];
    env?: Record<string, string>;
    allowLocalTools?: boolean;
  },
): AcpProcessSession {
  const tempDir = mkdtempSync(join(tmpdir(), "vektor-claude-"));
  const mcpConfigPath = join(tempDir, "mcp.json");
  const mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
  for (const server of options.mcpServers) {
    mcpServers[server.name] = {
      command: server.command,
      args: server.args,
      env: server.env,
    };
  }
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }, null, 2), "utf8");

  const proc = Bun.spawn(
    [
      binary,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--mcp-config",
      mcpConfigPath,
      "--dangerously-skip-permissions",
      ...(options.allowLocalTools
        ? ["--add-dir", options.cwd]
        : ["--disallowedTools", LOCAL_CLAUDE_TOOLS.join(",")]),
    ],
    {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );

  let activeTurn:
    | {
        onUpdate: (update: AcpUpdate) => void;
        resolve: (end: AcpTurnEnd) => void;
        reject: (error: Error) => void;
        emittedText: boolean;
      }
    | undefined;
  let closed = false;
  let cancelled = false;

  const reader = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) handleLine(line);
          newline = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) handleLine(buffer.trim());
    } finally {
      if (activeTurn) {
        const turn = activeTurn;
        activeTurn = undefined;
        if (cancelled) turn.resolve("cancelled");
        else turn.reject(new Error("Claude exited before finishing the turn."));
      }
    }
  })();

  function handleLine(line: string) {
    let event: ClaudeStreamMessage;
    try {
      event = JSON.parse(line) as ClaudeStreamMessage;
    } catch {
      return;
    }
    const turn = activeTurn;
    if (!turn) return;

    if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block.type === "text" && block.text) {
          turn.emittedText = true;
          turn.onUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: block.text },
          });
        } else if (block.type === "thinking" && block.thinking) {
          turn.onUpdate({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: block.thinking },
          });
        } else if (block.type === "tool_use" && block.id && block.name) {
          turn.onUpdate({
            sessionUpdate: "tool_call",
            toolCallId: block.id,
            title: block.name,
            rawInput: block.input,
          });
        }
      }
      return;
    }

    if (event.type === "user" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block.type === "tool_result" && block.tool_use_id) {
          turn.onUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: block.tool_use_id,
            status: block.is_error ? "failed" : "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: toolResultText(block.content) },
              },
            ],
          });
        }
      }
      return;
    }

    if (event.type === "result") {
      activeTurn = undefined;
      if (event.is_error) {
        turn.reject(new Error(event.result || "Claude returned an error."));
      } else {
        if (!turn.emittedText && typeof event.result === "string" && event.result) {
          turn.onUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: event.result },
          });
        }
        turn.resolve(cancelled ? "cancelled" : "end_turn");
      }
    }
  }

  return {
    prompt(text, onUpdate) {
      if (closed) return Promise.reject(new Error("Claude session is closed."));
      cancelled = false;
      return new Promise<AcpTurnEnd>((resolve, reject) => {
        activeTurn = { onUpdate, resolve, reject, emittedText: false };
        const message = {
          type: "user",
          message: { role: "user", content: text },
        };
        proc.stdin.write(`${JSON.stringify(message)}\n`);
        proc.stdin.flush();
      });
    },
    cancel() {
      cancelled = true;
      proc.kill();
    },
    async close() {
      closed = true;
      proc.kill();
      await Promise.allSettled([proc.exited, reader]);
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}
