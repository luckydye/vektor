import { acpHttpClient } from "@vektorapp/agent/acp";
import { openAcpSession, spawnTransport } from "@vektorapp/agent/acp/process";
import type { Adapter } from "./types.ts";

export function commandAdapter(command: string[]): Adapter {
  return {
    open: ({ cwd, mcp, policy }) =>
      openAcpSession(spawnTransport(command, { cwd }), {
        cwd,
        mcpServers: [mcp],
        policy,
      }),
  };
}

export function vektorAdapter(connection: {
  host: string;
  token: string | undefined;
  spaceId: string;
}): Adapter {
  const { host, token, spaceId } = connection;
  const client = acpHttpClient(
    `${host}/api/v1/chat/acp`,
    token ? { Authorization: `Bearer ${token}` } : {},
  );
  return {
    async open(init) {
      const { sessionId } = await client.call<{ sessionId: string }>("session/new", {
        spaceId,
        title: `Node session ${init.sessionId}`.slice(0, 60),
      });
      let controller = new AbortController();
      return {
        async prompt(text, onUpdate) {
          controller = new AbortController();
          const { signal } = controller;
          try {
            const stream = await client.stream(
              "session/prompt",
              {
                sessionId,
                spaceId,
                prompt: [{ type: "text", text }],
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              },
              signal,
            );
            return await stream.read({ onUpdate });
          } catch (error) {
            if (signal.aborted) return "cancelled";
            throw error;
          }
        },
        cancel() {
          controller.abort();
          void client.call("session/cancel", { spaceId, sessionId }).catch(() => {});
        },
        async close() {},
      };
    },
  };
}
