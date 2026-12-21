import type { CoreBody } from "#core/native/index.d.ts";

type BodySource = () => Promise<Buffer | null>;

export function bodySource(reader: ReadableStreamDefaultReader<Uint8Array>): BodySource {
  return async () => {
    const { done, value } = await reader.read();
    return done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  };
}

/** Hands a stream to the core chunk by chunk, cancelling it when the core gives up on it. */
export async function withBodySource<T>(
  body: ReadableStream<Uint8Array>,
  run: (source: BodySource) => Promise<T>,
): Promise<T> {
  const reader = body.getReader();
  try {
    return await run(bodySource(reader));
  } catch (error) {
    // Cancelling a stream that failed by itself rejects with that same failure.
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function bodyToStream(body: CoreBody): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await body.next();
      if (chunk === null) {
        controller.close();
        return;
      }
      controller.enqueue(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
    },
    cancel: () => body.close(),
  });
}
