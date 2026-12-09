import { api } from "#api/client.ts";
import {
  encodePcm16le,
  resample,
  rms,
  TRANSCRIBE_SAMPLE_RATE,
  trimSilence,
} from "#transcribe/audio.ts";
import { transcribeOnDevice } from "#transcribe/on-device.ts";

/**
 * Microphone capture for dictation.
 *
 * We take raw samples from an `AudioWorklet` instead of using
 * `MediaRecorder`: the worklet gives us PCM we can resample ourselves, while
 * `MediaRecorder` would hand back WebM/Opus that the server (and every Safari
 * version that matters) cannot decode without a second codec.
 */

const WORKLET_SOURCE = `
class VektorCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const frames = input[0].length;
    const mono = new Float32Array(frames);
    for (let channel = 0; channel < input.length; channel++) {
      const samples = input[channel];
      for (let i = 0; i < frames; i++) mono[i] += samples[i] / input.length;
    }
    this.port.postMessage(mono, [mono.buffer]);
    return true;
  }
}
registerProcessor("vektor-capture", VektorCaptureProcessor);
`;

export interface CaptureOptions {
  /** Called with the current level (0..1) roughly every 40 ms. */
  onLevel?: (level: number) => void;
  /** Safety valve: stop automatically after this long. Defaults to 2 min. */
  maxDurationMs?: number;
  /** Called when the cap is reached, so the UI can flush the recording. */
  onMaxDuration?: () => void;
}

export interface Recording {
  pcm: Uint8Array;
  sampleRate: number;
  durationMs: number;
}

export class CaptureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CaptureError";
  }
}

/** getUserMedia rejects with a DOMException whose name explains the failure. */
function accessErrorMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "microphone permission was denied";
    case "NotFoundError":
    case "OverconstrainedError":
      return "no microphone is available";
    case "NotReadableError":
      return "the microphone is already in use";
    default:
      return "could not open the microphone";
  }
}

let workletUrl: string | null = null;

function captureWorkletUrl(): string {
  workletUrl ??= URL.createObjectURL(
    new Blob([WORKLET_SOURCE], { type: "text/javascript" }),
  );
  return workletUrl;
}

export class VoiceCapture {
  #context: AudioContext;
  #stream: MediaStream;
  #node: AudioWorkletNode;
  #chunks: Float32Array[] = [];
  #sampleRate: number;
  #startedAt = performance.now();
  #stopped = false;
  #onLevel?: (level: number) => void;
  #maxTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(
    context: AudioContext,
    stream: MediaStream,
    node: AudioWorkletNode,
    options: CaptureOptions,
  ) {
    this.#context = context;
    this.#stream = stream;
    this.#node = node;
    this.#sampleRate = context.sampleRate;
    this.#onLevel = options.onLevel;

    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      const chunk = event.data;
      if (!chunk || chunk.length === 0) return;
      this.#chunks.push(chunk);
      this.#onLevel?.(Math.min(1, rms(chunk) * 4));
    };

    const maxDuration = options.maxDurationMs ?? 120_000;
    this.#maxTimer = setTimeout(() => {
      options.onMaxDuration?.();
    }, maxDuration);
  }

  static async start(options: CaptureOptions = {}): Promise<VoiceCapture> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new CaptureError("this browser cannot access a microphone");
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      throw new CaptureError(accessErrorMessage(error), { cause: error });
    }

    const context = new AudioContext({ latencyHint: "interactive" });
    try {
      await context.audioWorklet.addModule(captureWorkletUrl());
      if (context.state === "suspended") await context.resume();

      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, "vektor-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
      });
      source.connect(node);
      return new VoiceCapture(context, stream, node, options);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      void context.close();
      throw new CaptureError("could not start audio capture", { cause: error });
    }
  }

  /** Milliseconds since capture started. */
  get elapsedMs(): number {
    return Math.round(performance.now() - this.#startedAt);
  }

  /** Stop the microphone and return the recording resampled to 16 kHz. */
  async stop(): Promise<Recording> {
    if (this.#stopped) throw new CaptureError("this capture already stopped");
    this.#stopped = true;
    this.#teardown();

    const total = this.#chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of this.#chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.#chunks = [];

    if (merged.length === 0) {
      throw new CaptureError("nothing was recorded");
    }

    const trimmed = trimSilence(merged, { sampleRate: this.#sampleRate });
    if (trimmed.length === merged.length && rms(merged) < 0.003) {
      throw new CaptureError("the recording is silent");
    }

    const samples = resample(trimmed, this.#sampleRate, TRANSCRIBE_SAMPLE_RATE);
    return {
      pcm: encodePcm16le(samples),
      sampleRate: TRANSCRIBE_SAMPLE_RATE,
      durationMs: Math.round((samples.length / TRANSCRIBE_SAMPLE_RATE) * 1000),
    };
  }

  /** Stop without producing a recording. */
  cancel(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#chunks = [];
    this.#teardown();
  }

  #teardown(): void {
    if (this.#maxTimer) {
      clearTimeout(this.#maxTimer);
      this.#maxTimer = null;
    }
    this.#node.port.onmessage = null;
    this.#node.disconnect();
    for (const track of this.#stream.getTracks()) track.stop();
    this.#onLevel?.(0);
    void this.#context.close().catch(() => undefined);
  }
}

export interface TranscribeResponse {
  text: string;
  durationMs: number;
  processingMs: number;
  model: string;
  language: string | null;
}

/** POST a finished recording to the server. */
export async function transcribeRecording(
  recording: Recording,
  options: { language?: string; signal?: AbortSignal } = {},
): Promise<TranscribeResponse> {
  // A local model, when the deployment offers one, keeps the audio in the tab.
  const local = await transcribeOnDevice(recording, options.language);
  if (local) return local;

  return api.apiFetch<TranscribeResponse>(api.baseUrl, "/api/v1/transcribe", {
    method: "POST",
    query: {
      sampleRate: recording.sampleRate,
      language: options.language,
    },
    headers: { "Content-Type": "audio/pcm" },
    // Copy so the body is backed by a plain ArrayBuffer (BodyInit rejects
    // SharedArrayBuffer-backed views).
    body: new Uint8Array(recording.pcm),
    signal: options.signal,
  });
}
