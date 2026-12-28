import { type AcpTurnEnd, type AcpUpdate, turnEnd } from "#agent-lib/acp/protocol.ts";
import { parseSSE } from "#agent-lib/providers/stream.ts";

export type AcpStreamHandlers = {
  onUpdate(update: AcpUpdate): void;
  /** Whatever the server sends besides the protocol's own updates. */
  onNotification?(method: string, params: unknown): void;
};

export type AcpStream = { read(handlers: AcpStreamHandlers): Promise<AcpTurnEnd> };

/** Talks to an agent behind `acpStreamResponse`. */
export function acpHttpClient(
  url: string,
  headers: Record<string, string> = {},
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  async function post(method: string, params: object, signal?: AbortSignal) {
    const id = crypto.randomUUID();
    const response = await send(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    if (!response.ok) {
      throw new Error(
        `ACP ${method} failed (${response.status}): ${await response.text()}`,
      );
    }
    return { id, response };
  }

  return {
    async call<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
      const { response } = await post(method, params, signal);
      return ((await response.json()) as { result: T }).result;
    },

    async stream(
      method: "session/prompt" | "session/load",
      params: object,
      signal?: AbortSignal,
    ): Promise<AcpStream> {
      const { id, response } = await post(method, params, signal);
      const { body } = response;
      if (!body) throw new Error(`ACP ${method} returned no body`);
      return { read: (handlers) => readStream(id, body, handlers) };
    },
  };
}

type Message = {
  id?: string;
  method?: string;
  params?: unknown;
  result?: { stopReason?: unknown };
  error?: { message: string };
};

async function readStream(
  id: string,
  body: ReadableStream<Uint8Array>,
  handlers: AcpStreamHandlers,
): Promise<AcpTurnEnd> {
  for await (const chunk of parseSSE(body)) {
    const { id: answered, method, params, result, error } = chunk as Message;
    if (error) throw new Error(error.message);
    if (answered === id && result) return turnEnd(result.stopReason);
    if (method === "session/update") {
      handlers.onUpdate((params as { update: AcpUpdate }).update);
    } else if (method) {
      handlers.onNotification?.(method, params);
    }
  }
  throw new Error("The agent's answer was cut off.");
}
