import {
  CaptureError,
  type Recording,
  transcribeRecording,
  VoiceCapture,
} from "#transcribe/capture.ts";
import { warmOnDevice } from "#transcribe/on-device.ts";

/**
 * One push-to-talk take: capture, transcribe, and hand the text to the UI.
 *
 * The controller owns the microphone and the state machine, but not the DOM:
 * callers render the state however they like and receive the transcript once
 * it is ready. Only one take runs at a time across every controller on the
 * page, so starting one elsewhere closes the previous microphone.
 */

export type DictationState = "idle" | "starting" | "recording" | "transcribing";

const SPEECH_LEVEL = 0.04;

export interface DictationOptions {
  /** ISO language hint passed to the transcriber, e.g. "de". */
  language?: string;
  /** Hard cap for a single take. */
  maxDurationMs?: number;
  /** Hands-free turns finish after this much silence following speech. */
  silenceTimeoutMs?: number;
  /** Hands-free turns give up when no speech starts within this time. */
  initialSilenceTimeoutMs?: number;
  onState?: (state: DictationState) => void;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  /** A take that produced no text rather than an error. */
  onEmpty?: () => void;
}

let active: Dictation | null = null;

export class Dictation {
  #options: DictationOptions;
  #state: DictationState = "idle";
  #capture: VoiceCapture | null = null;
  #speechDetected = false;
  #lastSpeechAt = 0;
  #startedAt = 0;

  constructor(options: DictationOptions) {
    this.#options = options;
  }

  get state(): DictationState {
    return this.#state;
  }

  async toggle(): Promise<void> {
    if (this.#state === "recording") await this.finish();
    else if (this.#state === "idle") await this.start();
  }

  async start(): Promise<void> {
    if (this.#state !== "idle") return;
    if (active && active !== this) active.cancel();
    active = this;
    this.#setState("starting");

    // Fetch and load the on-device model while the user is still speaking.
    warmOnDevice(this.#options.language);

    this.#speechDetected = false;
    this.#lastSpeechAt = 0;
    try {
      this.#capture = await VoiceCapture.start({
        maxDurationMs: this.#options.maxDurationMs ?? 180_000,
        onMaxDuration: () => void this.finish(),
        onLevel: (level) => this.#onLevel(level),
      });
    } catch (error) {
      this.#reset();
      this.#options.onError(
        error instanceof CaptureError ? error.message : "could not start the microphone",
      );
      return;
    }

    if (this.#state !== "starting") {
      // Cancelled while the browser was still asking for permission.
      this.#capture.cancel();
      this.#capture = null;
      return;
    }

    this.#startedAt = performance.now();
    this.#setState("recording");
  }

  async finish(): Promise<void> {
    if (this.#state !== "recording" || !this.#capture) return;
    this.#setState("transcribing");

    let recording: Recording;
    try {
      recording = await this.#capture.stop();
    } catch (error) {
      this.#reset();
      this.#options.onError(
        error instanceof CaptureError ? error.message : "the recording failed",
      );
      return;
    } finally {
      this.#capture = null;
    }

    try {
      const result = await transcribeRecording(recording, {
        language: this.#options.language,
      });
      const text = result.text.trim();
      if (text) this.#options.onTranscript(text);
      else this.#options.onEmpty?.();
    } catch (error) {
      this.#options.onError(error instanceof Error ? error.message : "transcription failed");
    } finally {
      this.#reset();
    }
  }

  cancel(): void {
    if (this.#state === "idle") return;
    this.#capture?.cancel();
    this.#capture = null;
    this.#reset();
  }

  #onLevel(level: number): void {
    if (this.#state !== "recording") return;
    const silenceTimeout = this.#options.silenceTimeoutMs;
    if (silenceTimeout === undefined) return;
    const now = performance.now();
    if (level >= SPEECH_LEVEL) {
      this.#speechDetected = true;
      this.#lastSpeechAt = now;
      return;
    }
    if (!this.#speechDetected) {
      const initialSilenceTimeout = this.#options.initialSilenceTimeoutMs;
      if (
        initialSilenceTimeout !== undefined &&
        now - this.#startedAt >= initialSilenceTimeout
      ) {
        this.cancel();
        this.#options.onEmpty?.();
      }
      return;
    }
    if (now - this.#lastSpeechAt >= silenceTimeout) void this.finish();
  }

  #reset(): void {
    if (active === this) active = null;
    this.#setState("idle");
  }

  #setState(state: DictationState): void {
    this.#state = state;
    this.#options.onState?.(state);
  }
}
