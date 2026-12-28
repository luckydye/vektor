import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { appLogger } from "#observability/logger.ts";
import { decodeRecording, TRANSCRIBE_SAMPLE_RATE } from "#transcribe/audio.ts";
import {
  TranscriberUnavailableError,
  TranscriptionFailedError,
  TranscriptionRejectedError,
} from "#transcribe/types.ts";

/** 5 minutes of 16 kHz mono 16-bit audio, with headroom for a WAV header. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * `POST /api/v1/transcribe`
 *
 * Body: raw 16-bit little-endian PCM (mono, `?sampleRate=`, default 16 kHz) or
 * a 16-bit WAV file. Responds with `{ text, durationMs, processingMs, model }`.
 *
 * Kept deliberately dumb: one clip in, one string out. Streaming, VAD and
 * punctuation formatting happen on the client so the endpoint stays cheap to
 * proxy and easy to reuse from the desktop and mobile shells.
 *
 * @tag Transcription
 * @body binary
 * @query sampleRate integer Sample rate of the body in Hz, 8000–192000 (default 16000)
 * @query language Language hint passed to the engine, e.g. `de`
 * @status 200
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      requireUser(context);

      const transcriber = context.var.services.transcriber;
      if (!transcriber.available) {
        throw new TranscriberUnavailableError();
      }

      const url = new URL(context.req.url);
      const sampleRate = readSampleRate(url.searchParams.get("sampleRate"));
      const declaredLength = Number(context.req.header("content-length") ?? "");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        return errorResponse("recording is too large", 413);
      }

      const body = await readBodyCapped(context.req.raw, MAX_BODY_BYTES);
      if (body === null) {
        return errorResponse("recording is too large", 413);
      }
      if (body.byteLength === 0) {
        throw badRequestResponse("request body is empty");
      }

      const { samples, sampleRate: detectedRate } = decodeRecording(body, sampleRate);
      const result = await transcriber.transcribe({
        samples,
        sampleRate: detectedRate,
        language: url.searchParams.get("language")?.trim() || undefined,
      });

      appLogger.info("[transcribe] request", {
        audioMs: result.durationMs,
        processingMs: result.processingMs,
        realtimeFactor: Number(
          (result.processingMs / Math.max(1, result.durationMs)).toFixed(2),
        ),
        chars: result.text.length,
      });

      return jsonResponse(result);
    },
    {
      fallbackMessage: "Failed to transcribe recording",
      onError: (error) => {
        if (error instanceof TranscriberUnavailableError) {
          return errorResponse(error.message, 503);
        }
        if (error instanceof TranscriptionRejectedError) {
          return badRequestResponse(error.message);
        }
        if (error instanceof TranscriptionFailedError) {
          appLogger.error("[transcribe] engine failure", { error });
          return errorResponse(error.message, 502);
        }
        return undefined;
      },
    },
  );

function readSampleRate(raw: string | null): number {
  if (raw === null || raw.trim() === "") return TRANSCRIBE_SAMPLE_RATE;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 8_000 || value > 192_000) {
    throw badRequestResponse("sampleRate must be between 8000 and 192000");
  }
  return Math.round(value);
}

async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const stream = request.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
