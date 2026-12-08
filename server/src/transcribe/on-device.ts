import { api } from "#api/client.ts";
import { decodePcm16le, TRANSCRIBE_SAMPLE_RATE } from "#transcribe/audio.ts";

/**
 * On-device dictation through tstt (WebAssembly).
 *
 * The deployment can offer a model to the editor (`/api/v1/transcribe/
 * on-device`). When it does, the clip is decoded in a worker in the user's own
 * browser and never posted. Anything that goes wrong — model missing, wrong
 * language, wasm unsupported — falls back to the server endpoint, so the
 * feature is an optimisation and not a new failure mode.
 */

interface OnDeviceStatus {
  available: boolean;
  model?: string;
  language?: string;
  modelBytes?: number;
  wasmUrl?: string;
  modelUrl?: string;
}

export interface LocalRecording {
  pcm: Uint8Array;
  sampleRate: number;
  durationMs: number;
}

export interface LocalTranscript {
  text: string;
  durationMs: number;
  processingMs: number;
  model: string;
  language: string | null;
}

interface PendingRequest {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

let statusRequest: Promise<OnDeviceStatus | null> | null = null;
let workerRequest: Promise<Worker | null> | null = null;
let unavailable = false;
let nextRequestId = 1;

const pending = new Map<number, PendingRequest>();

function status(): Promise<OnDeviceStatus | null> {
  statusRequest ??= api
    .apiFetch<OnDeviceStatus>(api.baseUrl, "/api/v1/transcribe/on-device")
    .catch(() => null);
  return statusRequest;
}

/** Primary language subtag, lower case (`de-DE` -> `de`). */
function primary(tag: string | null | undefined): string | null {
  const value = tag?.trim().toLowerCase();
  return value ? (value.split(/[-_]/)[0] ?? null) : null;
}

function resolveLanguage(language: string | undefined): string | null {
  if (language) return primary(language);
  if (typeof navigator !== "undefined") return primary(navigator.language);
  return null;
}

/**
 * Whether the local model can handle this recording.
 *
 * The model is single-language; with no hint at all (no editor option and no
 * `navigator.language`) it is trusted, because the deployment chose it.
 */
function matches(language: string | null, model: string | undefined): boolean {
  const modelLanguage = primary(model);
  if (!modelLanguage) return true;
  return language === null || language === modelLanguage;
}

function failPending(message: string): void {
  for (const request of pending.values()) request.reject(new Error(message));
  pending.clear();
}

function absolute(url: string): string {
  // Assets are served by the API origin; in the common same-origin setup that
  // is just `location.origin`, and `baseUrl` covers a split web/API deploy.
  return new URL(url, api.baseUrl || window.location.origin).href;
}

function start(status: OnDeviceStatus): Promise<Worker | null> {
  return new Promise((resolve) => {
    if (typeof Worker === "undefined" || !status.wasmUrl || !status.modelUrl) {
      unavailable = true;
      resolve(null);
      return;
    }

    let ready = false;
    let settled = false;
    const settle = (worker: Worker | null) => {
      if (settled) return;
      settled = true;
      resolve(worker);
    };

    const worker = new Worker(new URL("./tstt.worker.ts", import.meta.url), {
      type: "module",
      name: "vektor-transcribe",
    });

    worker.addEventListener("message", (event: MessageEvent) => {
      const message = event.data as
        | { type: "ready" }
        | { type: "progress"; loaded: number; total: number }
        | { type: "result"; id: number; text: string; processingMs: number }
        | { type: "error"; id?: number; message: string };

      if (message.type === "ready") {
        ready = true;
        settle(worker);
        return;
      }
      if (message.type === "progress") return;
      if (message.type === "error") {
        if (message.id === undefined) {
          // Loading the engine or the model failed: stop trying for this page.
          unavailable = true;
          workerRequest = null;
          worker.terminate();
          failPending(message.message);
          if (!ready) settle(null);
          return;
        }
        pending.get(message.id)?.reject(new Error(message.message));
        pending.delete(message.id);
        return;
      }
      pending.get(message.id)?.resolve(message.text);
      pending.delete(message.id);
    });

    worker.addEventListener("error", (event) => {
      unavailable = true;
      workerRequest = null;
      worker.terminate();
      failPending(event.message || "the on-device worker crashed");
      if (!ready) settle(null);
    });

    worker.postMessage({
      type: "init",
      wasmUrl: absolute(status.wasmUrl),
      modelUrl: absolute(status.modelUrl),
      modelBytes: status.modelBytes ?? 0,
    });
  });
}

function ensureWorker(status: OnDeviceStatus): Promise<Worker | null> {
  workerRequest ??= start(status);
  return workerRequest;
}

/**
 * Start downloading the engine and the model while the user is still speaking.
 *
 * Safe to call on every take: the work happens once per page.
 */
export function warmOnDevice(language?: string): void {
  if (unavailable) return;
  void (async () => {
    const current = await status();
    if (!current?.available) return;
    if (!matches(resolveLanguage(language), current.language)) return;
    await ensureWorker(current);
  })();
}

/**
 * Transcribe locally, or return `null` to let the caller use the server.
 *
 * The recording is already mono 16 kHz PCM (see `VoiceCapture.stop`), so it
 * only needs widening to float samples.
 */
export async function transcribeOnDevice(
  recording: LocalRecording,
  language?: string,
): Promise<LocalTranscript | null> {
  if (unavailable) return null;

  const current = await status();
  if (!current?.available) return null;
  if (!matches(resolveLanguage(language), current.language)) return null;

  const worker = await ensureWorker(current);
  if (!worker) return null;

  const samples = decodePcm16le(recording.pcm);
  if (samples.length === 0) return null;

  const durationMs = Math.round((samples.length / TRANSCRIBE_SAMPLE_RATE) * 1000);
  const started = performance.now();
  const id = nextRequestId++;

  try {
    const text = await new Promise<string>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ type: "transcribe", id, samples }, [samples.buffer]);
    });

    return {
      text,
      language: current.language ?? null,
      durationMs,
      processingMs: Math.round(performance.now() - started),
      model: `${current.model ?? "tstt"} (on-device)`,
    };
  } catch {
    // A failed decode is not worth retrying this page; the server still works.
    unavailable = true;
    worker.terminate();
    workerRequest = null;
    pending.delete(id);
    return null;
  }
}
