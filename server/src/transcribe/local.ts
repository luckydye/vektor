import { config } from "#config";
import { appLogger } from "#observability/logger.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import {
  durationMs,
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
 * Long-lived worker that keeps the Parakeet model resident and answers on
 * stdin/stdout:
 *
 *   request : u32 sample_count, then sample_count * f32 (mono, 16 kHz)
 *   response: u32 byte_length, then utf-8 text
 *
 * `server/native/transcribe/worker/worker.cpp` implements it on top of
 * whisper.cpp's `libparakeet`. Spawning the worker per request would pay the
 * model load (~1 s) every time, which is what makes dictation feel sluggish;
 * keeping it warm turns an 11 s recording into roughly one second of work.
 */
const READY_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 120_000;

interface WorkerProcess {
  proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
  buffer: Uint8Array;
  waiters: Array<() => void>;
  failure: Error | null;
}

class ParakeetWorker {
  #worker: WorkerProcess | null = null;
  #starting: Promise<WorkerProcess> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      binary: string;
      model: string;
      threads: number;
      idleMs: number;
    },
  ) {}

  get running(): boolean {
    return this.#worker !== null;
  }

  async transcribe(samples: Float32Array, signal?: AbortSignal): Promise<string> {
    const run = this.#queue.then(() => this.#run(samples, signal));
    // Keep the chain alive when one request fails.
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    this.#clearIdleTimer();
    const worker = this.#worker;
    this.#worker = null;
    if (!worker) return;
    try {
      const length = new Uint8Array(4);
      worker.proc.stdin.write(length);
      await worker.proc.stdin.flush();
    } catch {}
    try {
      worker.proc.kill();
    } catch {}
  }

  async #run(samples: Float32Array, signal?: AbortSignal): Promise<string> {
    this.#clearIdleTimer();
    const worker = await this.#ensureWorker();
    try {
      const result = await withTimeout(
        this.#roundTrip(worker, samples),
        REQUEST_TIMEOUT_MS,
        "transcription timed out",
        signal,
      );
      this.#scheduleIdleShutdown();
      return result;
    } catch (error) {
      // A killed or wedged worker cannot be trusted any more.
      await this.stop();
      throw error;
    }
  }

  async #roundTrip(worker: WorkerProcess, samples: Float32Array): Promise<string> {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, samples.length, true);
    worker.proc.stdin.write(header);
    worker.proc.stdin.write(
      new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
    );
    await worker.proc.stdin.flush();

    const lengthBytes = await this.#take(worker, 4);
    const length = new DataView(
      lengthBytes.buffer,
      lengthBytes.byteOffset,
      lengthBytes.byteLength,
    ).getUint32(0, true);
    const text =
      length === 0 ? "" : new TextDecoder().decode(await this.#take(worker, length));

    if (text === "\x01") {
      throw new TranscriptionFailedError("the transcription worker rejected the audio");
    }
    return text.trim();
  }

  async #ensureWorker(): Promise<WorkerProcess> {
    if (this.#worker) return this.#worker;
    this.#starting ??= this.#spawn().finally(() => {
      this.#starting = null;
    });
    this.#worker = await this.#starting;
    return this.#worker;
  }

  async #spawn(): Promise<WorkerProcess> {
    const { binary, model, threads } = this.options;
    const proc = Bun.spawn([binary, model, String(threads)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });

    const worker: WorkerProcess = {
      proc,
      buffer: new Uint8Array(0),
      waiters: [],
      failure: null,
    };
    void this.#pump(worker);

    const ready = await withTimeout(
      this.#readLine(worker),
      READY_TIMEOUT_MS,
      "transcription worker did not become ready",
    );
    if (ready.trim() !== "ready") {
      proc.kill();
      throw new TranscriptionFailedError(
        `unexpected transcription worker greeting: ${JSON.stringify(ready)}`,
      );
    }

    appLogger.info("[transcribe] parakeet worker ready", {
      model,
      threads,
      pid: proc.pid,
    });
    return worker;
  }

  async #pump(worker: WorkerProcess): Promise<void> {
    const reader = worker.proc.stdout.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) this.#append(worker, value);
      }
      worker.failure ??= new TranscriptionFailedError(
        "transcription worker exited unexpectedly",
      );
    } catch (error) {
      worker.failure = new TranscriptionFailedError("lost the transcription worker", {
        cause: error,
      });
    } finally {
      // Unblock anyone waiting on bytes that will never arrive.
      for (const wake of worker.waiters.splice(0)) wake();
    }
  }

  #append(worker: WorkerProcess, chunk: Uint8Array): void {
    const merged = new Uint8Array(worker.buffer.length + chunk.length);
    merged.set(worker.buffer);
    merged.set(chunk, worker.buffer.length);
    worker.buffer = merged;
    for (const wake of worker.waiters.splice(0)) wake();
  }

  async #take(worker: WorkerProcess, length: number): Promise<Uint8Array> {
    while (worker.buffer.length < length) {
      if (worker.failure) throw worker.failure;
      await new Promise<void>((resolve) => worker.waiters.push(resolve));
    }
    const taken = worker.buffer.slice(0, length);
    worker.buffer = worker.buffer.slice(length);
    return taken;
  }

  async #readLine(worker: WorkerProcess): Promise<string> {
    for (;;) {
      const index = worker.buffer.indexOf(0x0a);
      if (index >= 0) {
        const line = new TextDecoder().decode(worker.buffer.slice(0, index));
        worker.buffer = worker.buffer.slice(index + 1);
        return line;
      }
      if (worker.failure) throw worker.failure;
      await new Promise<void>((resolve) => worker.waiters.push(resolve));
    }
  }

  #scheduleIdleShutdown(): void {
    this.#clearIdleTimer();
    if (this.options.idleMs <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      void this.stop().catch(() => undefined);
    }, this.options.idleMs);
    // Never hold the process open just to idle out the model.
    (this.#idleTimer as { unref?: () => void }).unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TranscriptionFailedError(message)), ms);
    (timer as { unref?: () => void }).unref?.();
    const onAbort = () => reject(new TranscriptionFailedError("transcription aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function resolveEngineConfig(): {
  binary: string;
  model: string;
  threads: number;
  idleMs: number;
  maxSeconds: number;
} | null {
  const env = config();
  const binary = env.TRANSCRIBE_BIN?.trim();
  const model = env.TRANSCRIBE_MODEL?.trim();
  if (!binary || !model) return null;

  const threads = Math.max(1, positiveInt(env.TRANSCRIBE_THREADS, 4));
  return {
    binary,
    model,
    threads,
    idleMs: positiveInt(env.TRANSCRIBE_IDLE_MS, 5 * 60 * 1000),
    maxSeconds: positiveInt(env.TRANSCRIBE_MAX_SECONDS, 5 * 60),
  };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * The default transcriber for self-hosted deployments: a warm Parakeet
 * worker started from `VEKTOR_TRANSCRIBE_BIN`.
 *
 * Recording is a browser feature, but inference runs on the server so phones,
 * the desktop shell and 1-vCPU VPSes all share one code path, and so the
 * model is not shipped inside the web bundle.
 */
export function createLocalTranscriber(): Transcriber {
  const engine = resolveEngineConfig();
  if (!engine) {
    return {
      model: "none",
      available: false,
      async transcribe() {
        throw new TranscriberUnavailableError();
      },
    };
  }

  const worker = new ParakeetWorker(engine);
  const model = engine.model.split(/[\\/]/).pop() ?? engine.model;

  return {
    model,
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

      if (trimmed.length === 0 || seconds < 0.15) {
        throw new TranscriptionRejectedError("the recording contains no speech");
      }
      // Everything under ~-54 dBFS is room tone; sending it to the model only
      // invites hallucinated words.
      if (rms(trimmed) < 0.002) {
        throw new TranscriptionRejectedError("the recording contains no speech");
      }
      if (seconds > engine.maxSeconds) {
        throw new TranscriptionRejectedError(
          `recordings are limited to ${engine.maxSeconds} seconds`,
        );
      }

      const text = await worker.transcribe(trimmed);
      return {
        text,
        language: input.language ?? null,
        durationMs: durationMs(trimmed.length, TRANSCRIBE_SAMPLE_RATE),
        processingMs: Math.round(performance.now() - started),
        model,
      };
    },
  };
}
