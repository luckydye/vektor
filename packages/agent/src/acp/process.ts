import { answerPermission, type PermissionPolicy } from "#agent-lib/acp/permissions.ts";
import {
  type AcpTurnEnd,
  type AcpUpdate,
  INTERNAL_ERROR,
  messageOf,
  turnEnd,
} from "#agent-lib/acp/protocol.ts";

export type { PermissionPolicy };
export { openClaudeSession } from "./claude.ts";
export { openCodexSession } from "./codex.ts";

export type McpServer = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
};

type StdioTransport = {
  write(line: string): void;
  lines: AsyncIterable<string>;
  stop(): void;
  exited: Promise<unknown>;
};

export function spawnTransport(
  argv: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): StdioTransport {
  const proc = Bun.spawn(argv, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  async function* lines() {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        yield buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) yield buffer;
  }
  return {
    write(line) {
      proc.stdin.write(`${line}\n`);
      proc.stdin.flush();
    },
    lines: lines(),
    stop: () => proc.kill(),
    exited: proc.exited,
  };
}

type Handlers = {
  onNotification(method: string, params: unknown): void;
  onRequest(method: string, params: unknown): Promise<unknown>;
};

class StdioConnection {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    private transport: StdioTransport,
    private handlers: Handlers,
  ) {
    void this.read();
  }

  private async read() {
    try {
      for await (const line of this.transport.lines) {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        this.dispatch(message);
      }
    } finally {
      for (const call of this.pending.values()) {
        call.reject(new Error("The agent process exited."));
      }
      this.pending.clear();
    }
  }

  private dispatch(message: Record<string, unknown>) {
    const { id, method } = message;
    if (typeof method === "string") {
      if (id === undefined) {
        this.handlers.onNotification(method, message.params);
        return;
      }
      this.handlers.onRequest(method, message.params).then(
        (result) => this.write({ jsonrpc: "2.0", id, result }),
        (error: unknown) =>
          this.write({
            jsonrpc: "2.0",
            id,
            error: {
              code: INTERNAL_ERROR,
              message: messageOf(error),
            },
          }),
      );
      return;
    }
    const call = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!call) return;
    this.pending.delete(id as number);
    const error = message.error as { message?: string } | undefined;
    if (error) call.reject(new Error(error.message ?? "The agent returned an error."));
    else call.resolve(message.result);
  }

  private write(message: object) {
    this.transport.write(JSON.stringify(message));
  }

  request<T>(method: string, params: object): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: object) {
    this.write({ jsonrpc: "2.0", method, params });
  }
}

export type AcpProcessSession = {
  prompt(text: string, onUpdate: (update: AcpUpdate) => void): Promise<AcpTurnEnd>;
  cancel(): void;
  close(): Promise<void>;
};

/** Starts a session with the ACP agent behind `transport`, which belongs to it from here on. */
export async function openAcpSession(
  transport: StdioTransport,
  options: { cwd: string; mcpServers: McpServer[]; policy: PermissionPolicy },
): Promise<AcpProcessSession> {
  const policy: PermissionPolicy = {
    ...options.policy,
    mcpServers: options.policy.mcpServers ?? options.mcpServers.map((server) => server.name),
  };
  let onUpdate: ((update: AcpUpdate) => void) | undefined;
  const connection = new StdioConnection(transport, {
    onNotification(method, params) {
      if (method === "session/update") {
        onUpdate?.((params as { update: AcpUpdate }).update);
      }
    },
    async onRequest(method, params) {
      if (method === "session/request_permission") {
        return answerPermission(policy, params);
      }
      throw new Error(`Unsupported request: ${method}`);
    },
  });

  try {
    await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const { sessionId } = await connection.request<{ sessionId: string }>("session/new", {
      cwd: options.cwd,
      mcpServers: options.mcpServers.map((server) => ({
        ...server,
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      })),
    });

    return {
      async prompt(text, handler) {
        onUpdate = handler;
        try {
          const { stopReason } = await connection.request<{ stopReason: unknown }>(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text }] },
          );
          return turnEnd(stopReason);
        } finally {
          onUpdate = undefined;
        }
      },
      cancel: () => connection.notify("session/cancel", { sessionId }),
      async close() {
        transport.stop();
        await transport.exited;
      },
    };
  } catch (error) {
    transport.stop();
    throw error;
  }
}
