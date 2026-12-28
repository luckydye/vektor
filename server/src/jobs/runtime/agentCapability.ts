import { acpHttpClient, acpUpdateReader } from "@vektorapp/agent/acp";
import type { FetchApi } from "#agent/toolkit/config.ts";

/** Has the agent answer `text`. The result is what it says after its last tool call. */
export async function agentPrompt(
  text: string,
  options: {
    fetchApi: FetchApi;
    origin: string;
    spaceId: string;
    token: string;
    sessionId?: string;
    onLog: (message: string) => void;
    signal?: AbortSignal;
  },
): Promise<{ sessionId: string; text: string }> {
  if (!text.trim()) throw new Error("agentPrompt: text is required");
  const { spaceId, onLog, signal } = options;
  const client = acpHttpClient(
    `${options.origin}/api/v1/chat/acp`,
    { "X-Job-Token": options.token, "X-Space-Id": spaceId },
    (url, init) => options.fetchApi(new URL(url), init),
  );
  const sessionId =
    options.sessionId ??
    (
      await client.call<{ sessionId: string }>(
        "session/new",
        { title: text.trim().slice(0, 60) },
        signal,
      )
    ).sessionId;

  onLog(`Calling ACP agent (sessionId: ${sessionId})`);
  const stream = await client.stream(
    "session/prompt",
    { sessionId, prompt: [{ type: "text", text }] },
    signal,
  );
  const readUpdate = acpUpdateReader();
  let answer = "";
  const stopReason = await stream.read({
    onUpdate(update) {
      const event = readUpdate(update);
      if (event?.type === "text") answer += event.text;
      if (event?.type === "status") onLog(event.text);
      if (event?.type === "tool_call") {
        onLog(`→ ${event.toolName}: ${event.toolArguments.slice(0, 300)}`);
        answer = "";
      }
      if (event?.type === "tool_result") {
        const preview = event.content.slice(0, 300) || "(empty)";
        onLog(`${event.isError ? "✗" : "←"} ${event.toolName}: ${preview}`);
      }
    },
  });
  if (!answer.trim()) {
    throw new Error(`Agent returned no text output (stopReason: ${stopReason})`);
  }
  onLog(`Output: ${answer.length} chars`);
  return { sessionId, text: answer };
}
