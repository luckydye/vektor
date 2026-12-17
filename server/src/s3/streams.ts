import { createHash } from "node:crypto";

export class S3RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "S3RequestError";
  }
}

const MAX_CHUNK_LINE_BYTES = 4096;

export function decodeAwsChunked(
  source: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let buffer = Buffer.alloc(0);
  let state: "size" | "data" | "trailer" | "done" = "size";
  let remaining = 0;

  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer =
          buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
        for (;;) {
          if (state === "size") {
            const crlf = buffer.indexOf("\r\n");
            if (crlf === -1) {
              if (buffer.length > MAX_CHUNK_LINE_BYTES) {
                throw new S3RequestError(
                  400,
                  "InvalidRequest",
                  "Malformed aws-chunked chunk header.",
                );
              }
              return;
            }
            const line = buffer.subarray(0, crlf).toString("ascii");
            buffer = buffer.subarray(crlf + 2);
            const sizePart = (line.split(";")[0] ?? "").trim();
            if (!/^[0-9a-fA-F]+$/.test(sizePart)) {
              throw new S3RequestError(
                400,
                "InvalidRequest",
                "Malformed aws-chunked chunk size.",
              );
            }
            const size = Number.parseInt(sizePart, 16);
            if (!Number.isSafeInteger(size) || size < 0) {
              throw new S3RequestError(
                400,
                "InvalidRequest",
                "Malformed aws-chunked chunk size.",
              );
            }
            if (size === 0) {
              state = "trailer";
              continue;
            }
            remaining = size;
            state = "data";
            continue;
          }

          if (state === "data") {
            if (buffer.length < remaining + 2) return;
            if (buffer[remaining] !== 0x0d || buffer[remaining + 1] !== 0x0a) {
              throw new S3RequestError(
                400,
                "InvalidRequest",
                "Malformed aws-chunked chunk terminator.",
              );
            }
            controller.enqueue(new Uint8Array(buffer.subarray(0, remaining)));
            buffer = buffer.subarray(remaining + 2);
            remaining = 0;
            state = "size";
            continue;
          }

          if (state === "trailer") {
            const crlf = buffer.indexOf("\r\n");
            if (crlf === -1) {
              if (buffer.length > MAX_CHUNK_LINE_BYTES) {
                throw new S3RequestError(
                  400,
                  "InvalidRequest",
                  "Malformed aws-chunked trailer.",
                );
              }
              return;
            }
            const line = buffer.subarray(0, crlf).toString("utf8");
            buffer = buffer.subarray(crlf + 2);
            if (line === "") {
              state = "done";
              if (buffer.length > 0) {
                throw new S3RequestError(
                  400,
                  "InvalidRequest",
                  "Unexpected data after aws-chunked trailer.",
                );
              }
              return;
            }
            if (!line.includes(":")) {
              throw new S3RequestError(
                400,
                "InvalidRequest",
                "Malformed aws-chunked trailer.",
              );
            }
            continue;
          }

          if (buffer.length > 0) {
            throw new S3RequestError(
              400,
              "InvalidRequest",
              "Unexpected data after aws-chunked body.",
            );
          }
          return;
        }
      },
      flush() {
        if (state !== "done") {
          throw new S3RequestError(
            400,
            "InvalidRequest",
            "Incomplete aws-chunked request body.",
          );
        }
      },
    }),
  );
}

export interface WrappedUpload {
  stream: ReadableStream<Uint8Array>;
  totalBytes: () => number;
}

export function wrapUploadStream(
  source: ReadableStream<Uint8Array>,
  options: { maxBytes: number; expectedSha256?: string },
): WrappedUpload {
  const hash = options.expectedSha256 ? createHash("sha256") : undefined;
  let total = 0;
  const stream = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > options.maxBytes) {
          throw new S3RequestError(
            400,
            "EntityTooLarge",
            `Your proposed upload exceeds the maximum allowed object size of ${options.maxBytes} bytes.`,
          );
        }
        hash?.update(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        if (!hash || !options.expectedSha256) return;
        const actual = hash.digest("hex");
        if (actual !== options.expectedSha256) {
          throw new S3RequestError(
            400,
            "XAmzContentSHA256Mismatch",
            "The provided x-amz-content-sha256 header does not match what was computed.",
          );
        }
      },
    }),
  );
  return { stream, totalBytes: () => total };
}

export function emptyBodyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}
