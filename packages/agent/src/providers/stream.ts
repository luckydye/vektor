export type PartialToolCall = { id: string; name: string; arguments: string };

export type ToolCallDelta = {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
};

export class ProviderHttpError extends Error {
  readonly status: number;
  /** How long the provider asked to be left alone. */
  readonly retryAfterMs?: number;

  constructor(
    readonly label: string,
    response: Response,
    body: string,
  ) {
    super(`${label} ${response.status}: ${body}`);
    this.name = "ProviderHttpError";
    this.status = response.status;
    this.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  }
}

/** The header holds either seconds or a date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop()!;
      for (const part of parts) {
        for (const line of part.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6);
          if (payload === "[DONE]") return;
          try {
            yield JSON.parse(payload) as Record<string, unknown>;
          } catch {}
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function* parseNDJSON(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        yield JSON.parse(trimmed) as Record<string, unknown>;
      }
    }

    const tail = buffer.trim();
    if (tail) {
      yield JSON.parse(tail) as Record<string, unknown>;
    }
  } finally {
    reader.releaseLock();
  }
}
