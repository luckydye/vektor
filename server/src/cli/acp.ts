import { randomUUID } from "node:crypto";

export async function streamAcpPrompt(
  host: string,
  authHeaders: Record<string, string>,
  params: Record<string, unknown>,
  onUpdate: (update: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(`${host}/api/v1/chat/acp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "session/prompt",
      params,
    }),
    signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => String(res.status));
    throw new Error(`ACP request failed (${res.status}): ${text}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let accumulatedText = "";
  let finalError: string | undefined;

  try {
    outer: while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";

      for (const part of parts) {
        const line = part.trim();
        if (!line.startsWith("data: ")) continue;
        const raw = line.slice(6);
        if (raw === "[DONE]") break outer;

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (msg.method === "session/update") {
          const params = msg.params as { update?: Record<string, unknown> } | undefined;
          const update = params?.update;
          if (update) {
            if (
              update.sessionUpdate === "agent_message_chunk" &&
              (update.content as { text?: string } | undefined)?.text
            ) {
              accumulatedText += (update.content as { text: string }).text;
            }
            onUpdate(update);
          }
        } else if ("error" in msg) {
          finalError =
            (msg.error as { message?: string })?.message ?? "Agent request failed";
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (finalError) throw new Error(finalError);
  return accumulatedText;
}

export async function acpCall<T>(
  host: string,
  authHeaders: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${host}/api/v1/chat/acp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
  });
  if (!res.ok) {
    throw new Error(`ACP ${method} failed (${res.status}): ${await res.text()}`);
  }
  return ((await res.json()) as { result: T }).result;
}
