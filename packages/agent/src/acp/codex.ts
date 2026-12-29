import type { AcpProcessSession, McpServer } from "#agent-lib/acp/process.ts";
import type { AcpTurnEnd, AcpUpdate } from "#agent-lib/acp/protocol.ts";

type CodexItem = {
  id?: string;
  type?: string;
  text?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | string | null;
  command?: string;
  aggregated_output?: string;
  exit_code?: number;
  status?: string;
};

type CodexEvent = {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  message?: string;
  error?: { message?: string } | string;
};

function mcpConfigArgs(servers: McpServer[]): string[] {
  const args: string[] = [];
  for (const server of servers) {
    const prefix = `mcp_servers.${server.name}`;
    args.push("-c", `${prefix}.command=${JSON.stringify(server.command)}`);
    args.push("-c", `${prefix}.args=${JSON.stringify(server.args)}`);
    for (const [key, value] of Object.entries(server.env)) {
      args.push("-c", `${prefix}.env.${key}=${JSON.stringify(value)}`);
    }
  }
  return args;
}

function itemResultText(item: CodexItem): string {
  if (typeof item.error === "string") return item.error;
  if (item.error && typeof item.error === "object" && item.error.message) {
    return item.error.message;
  }
  if (typeof item.aggregated_output === "string") return item.aggregated_output;
  if (typeof item.result === "string") return item.result;
  if (item.result !== undefined && item.result !== null) {
    return JSON.stringify(item.result);
  }
  return "";
}

/**
 * Runs Codex CLI (`codex exec --json` / `codex exec resume <threadId> --json`)
 * behind the same `AcpProcessSession` surface as ACP agents.
 */
export function openCodexSession(
  binary: string,
  options: {
    cwd: string;
    mcpServers: McpServer[];
    env?: Record<string, string>;
    allowLocalTools?: boolean;
  },
): AcpProcessSession {
  let threadId: string | null = null;
  let activeProc: Bun.Subprocess<"pipe", "pipe", "inherit"> | null = null;
  let closed = false;
  let cancelled = false;

  return {
    async prompt(text, onUpdate): Promise<AcpTurnEnd> {
      if (closed) throw new Error("Codex session is closed.");
      cancelled = false;

      const mcpArgs = mcpConfigArgs(options.mcpServers);
      const sandboxArgs = options.allowLocalTools
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : ["--sandbox", "read-only"];
      const argv = threadId
        ? [
            binary,
            "exec",
            "resume",
            threadId,
            "--json",
            "--skip-git-repo-check",
            ...(options.allowLocalTools
              ? ["--dangerously-bypass-approvals-and-sandbox"]
              : []),
            ...mcpArgs,
            "-",
          ]
        : [
            binary,
            "exec",
            "--json",
            "--skip-git-repo-check",
            ...sandboxArgs,
            "-C",
            options.cwd,
            ...mcpArgs,
            "-",
          ];

      const proc = Bun.spawn(argv, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      activeProc = proc;
      proc.stdin.write(text);
      void proc.stdin.end();

      let turnError: string | null = null;
      const decoder = new TextDecoder();
      let buffer = "";

      const handleLine = (line: string) => {
        let event: CodexEvent;
        try {
          event = JSON.parse(line) as CodexEvent;
        } catch {
          return;
        }

        if (event.type === "thread.started" && typeof event.thread_id === "string") {
          threadId = event.thread_id;
          return;
        }

        if (event.type === "error") {
          turnError = event.message || "Codex returned an error.";
          return;
        }

        if (event.type === "turn.failed") {
          turnError =
            typeof event.error === "string"
              ? event.error
              : (event.error?.message ?? "Codex turn failed.");
          return;
        }

        const item = event.item;
        if (!item) return;

        if (event.type === "item.started") {
          if (item.type === "mcp_tool_call" && item.id) {
            onUpdate({
              sessionUpdate: "tool_call",
              toolCallId: item.id,
              title: item.tool ?? item.server ?? "mcp",
              rawInput: item.arguments,
            });
          } else if (item.type === "command_execution" && item.id) {
            onUpdate({
              sessionUpdate: "tool_call",
              toolCallId: item.id,
              title: item.command ?? "shell",
              kind: "execute",
            });
          }
          return;
        }

        if (event.type === "item.completed") {
          if (item.type === "agent_message" && item.text) {
            onUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: item.text },
            });
          } else if (item.type === "reasoning" && item.text) {
            onUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: item.text },
            });
          } else if (
            (item.type === "mcp_tool_call" || item.type === "command_execution") &&
            item.id
          ) {
            const failed =
              item.status === "failed" ||
              Boolean(item.error) ||
              (typeof item.exit_code === "number" && item.exit_code !== 0);
            const update: AcpUpdate = {
              sessionUpdate: "tool_call_update",
              toolCallId: item.id,
              status: failed ? "failed" : "completed",
              content: [
                {
                  type: "content",
                  content: { type: "text", text: itemResultText(item) },
                },
              ],
            };
            onUpdate(update);
          }
        }
      };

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

        const exitCode = await proc.exited;
        if (cancelled) return "cancelled";
        if (turnError) throw new Error(turnError);
        if (exitCode !== 0) {
          throw new Error(`Codex exited with status ${exitCode}.`);
        }
        return "end_turn";
      } finally {
        if (activeProc === proc) activeProc = null;
      }
    },
    cancel() {
      cancelled = true;
      activeProc?.kill();
    },
    async close() {
      closed = true;
      cancelled = true;
      activeProc?.kill();
      if (activeProc) await activeProc.exited.catch(() => {});
    },
  };
}
