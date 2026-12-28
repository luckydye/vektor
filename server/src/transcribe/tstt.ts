import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "#config";
import { appLogger } from "#observability/logger.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import {
  durationMs,
  encodeWav,
  resample,
  rms,
  TRANSCRIBE_SAMPLE_RATE,
  trimSilence,
} from "./audio.ts";
import {
  type Transcriber,
  TranscriberUnavailableError,
  TranscriptionFailedError,
  type TranscriptionInput,
  TranscriptionRejectedError,
  type TranscriptionResult,
} from "./types.ts";

/**
 * [tstt](https://github.com/spelabs-ai/tstt) backend.
 *
 * tstt is a ~350 KB C99 engine for NVIDIA's NeMo models that loads its model in
 * ~20 ms and transcribes an hour of English in about half a minute on one core.
 * That makes a one-shot process per request cheap, so unlike the Parakeet
 * backend there is no worker to keep warm and no 750 MB resident model.
 *
 * The trade-off is coverage: one model is one language. The English
 * checkpoints and the 2021 `stt_<lang>_conformer_ctc_large` family convert;
 * the multilingual 0.6B Parakeet does not (128 mel bins, two predictor
 * layers). Keep `local.ts` for deployments that need many languages at once.
 */
const REQUEST_TIMEOUT_MS = 120_000;

function resolveConfig(): {
  binary: string;
  model: string;
  threads: number;
  maxSeconds: number;
  language: string;
} | null {
  const env = config();
  const binary = env.TRANSCRIBE_TSTT_BIN?.trim();
  const model = env.TRANSCRIBE_TSTT_MODEL?.trim();
  if (!binary || !model) return null;

  const threads = Math.max(1, positiveInt(env.TRANSCRIBE_THREADS, 4));
  return {
    binary,
    model,
    threads,
    maxSeconds: positiveInt(env.TRANSCRIBE_MAX_SECONDS, 5 * 60),
    language: env.TRANSCRIBE_TSTT_LANGUAGE?.trim().toLowerCase() || "en",
  };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function createTsttTranscriber(): Transcriber {
  const engine = resolveConfig();
  if (!engine) {
    return {
      model: "none",
      available: false,
      async transcribe() {
        throw new TranscriberUnavailableError();
      },
    };
  }

  const model = engine.model.split(/[\\/]/).pop() ?? engine.model;

  return {
    model: `${model} (tstt)`,
    available: true,
    async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
      assertOutsideTransaction("platform.transcriber.transcribe");

      const started = performance.now();
      if (
        input.sampleRate <= 0 ||
        input.samples.length / input.sampleRate > engine.maxSeconds
      ) {
        throw new TranscriptionRejectedError(
          `recordings are limited to ${engine.maxSeconds} seconds`,
        );
      }
      const samples =
        input.sampleRate === TRANSCRIBE_SAMPLE_RATE
          ? input.samples
          : resample(input.samples, input.sampleRate, TRANSCRIBE_SAMPLE_RATE);
      const trimmed = trimSilence(samples);
      const seconds = trimmed.length / TRANSCRIBE_SAMPLE_RATE;

      if (trimmed.length === 0 || seconds < 0.15 || rms(trimmed) < 0.002) {
        throw new TranscriptionRejectedError("the recording contains no speech");
      }
      if (seconds > engine.maxSeconds) {
        throw new TranscriptionRejectedError(
          `recordings are limited to ${engine.maxSeconds} seconds`,
        );
      }

      const wavPath = join(tmpdir(), `vektor-transcribe-${crypto.randomUUID()}.wav`);
      await Bun.write(wavPath, encodeWav(trimmed, TRANSCRIBE_SAMPLE_RATE));

      try {
        const proc = Bun.spawn(
          [engine.binary, "-m", engine.model, "-t", String(engine.threads), wavPath],
          { stdout: "pipe", stderr: "pipe" },
        );
        const timeout = setTimeout(() => proc.kill(), REQUEST_TIMEOUT_MS);
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]).finally(() => clearTimeout(timeout));

        if (code !== 0) {
          appLogger.error("[transcribe] tstt failed", {
            code,
            stderr: stderr.slice(-400),
          });
          throw new TranscriptionFailedError("the transcription engine failed");
        }

        return {
          text: stdout.replace(/\s+/g, " ").trim(),
          language: input.language ?? engine.language,
          durationMs: durationMs(trimmed.length, TRANSCRIBE_SAMPLE_RATE),
          processingMs: Math.round(performance.now() - started),
          model,
        };
      } finally {
        await Bun.file(wavPath)
          .delete()
          .catch(() => undefined);
      }
    },
  };
}
