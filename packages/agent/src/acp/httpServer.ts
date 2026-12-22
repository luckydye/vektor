import {
  type AcpTurnEnd,
  type AcpUpdate,
  INTERNAL_ERROR,
  messageOf,
} from "#agent-lib/acp/protocol.ts";

const HEARTBEAT_INTERVAL_MS = 15_000;

export type AcpConnection = {
  update(update: AcpUpdate): void;
  /** For what the protocol has no update for; prefix `method` with the host's name. */
  notify(method: string, params: object): void;
  /** Aborted once the client is gone; nothing more is sent then. */
  signal: AbortSignal;
};

/** Answers a request with server-sent events: what `run` sends, then how it ended. */
export function acpStreamResponse(
  request: { id: string | number | null; sessionId: string },
  run: (connection: AcpConnection) => Promise<AcpTurnEnd>,
): Response {
  const { id, sessionId } = request;
  const encoder = new TextEncoder();
  const gone = new AbortController();

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (text: string) => {
        if (gone.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`${text}\n\n`));
        } catch {
          gone.abort();
        }
      };
      const send = (message: object) =>
        write(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}`);
      const notify = (method: string, params: object) => send({ method, params });

      write(": connected");
      const heartbeat = setInterval(() => write(": heartbeat"), HEARTBEAT_INTERVAL_MS);
      try {
        const stopReason = await run({
          update: (update) => notify("session/update", { sessionId, update }),
          notify,
          signal: gone.signal,
        });
        send({ id, result: { stopReason } });
      } catch (error) {
        send({ id, error: { code: INTERNAL_ERROR, message: messageOf(error) } });
      } finally {
        clearInterval(heartbeat);
      }
      write("data: [DONE]");
      if (!gone.signal.aborted) controller.close();
    },
    cancel: () => gone.abort(),
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    },
  });
}
