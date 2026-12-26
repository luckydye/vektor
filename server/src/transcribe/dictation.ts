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

interface WebSpeechResult {
  readonly isFinal: boolean;
  readonly 0?: { transcript: string };
}

interface WebSpeechResultList {
  readonly length: number;
  readonly [index: number]: WebSpeechResult | undefined;
}

interface WebSpeechResultEvent {
  resultIndex: number;
  results: WebSpeechResultList;
}

interface WebSpeechErrorEvent {
  error: string;
}

interface WebSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: WebSpeechResultEvent) => void) | null;
  onerror: ((event: WebSpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type WebSpeechRecognitionConstructor = new () => WebSpeechRecognition;

function webSpeechRecognition(): WebSpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    SpeechRecognition?: WebSpeechRecognitionConstructor;
    webkitSpeechRecognition?: WebSpeechRecognitionConstructor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** Whether this browser has the Web Speech recognition API. */
export function webSpeechAvailable(): boolean {
  return webSpeechRecognition() !== null;
}

function webSpeechErrorMessage(error: string): string {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "microphone permission was denied";
    case "audio-capture":
      return "no microphone is available";
    case "network":
      return "speech recognition needs a network connection";
    case "language-not-supported":
      return "speech recognition does not support this language";
    default:
      return "could not recognise speech";
  }
}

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
  #recognition: WebSpeechRecognition | null = null;
  #webFinal = "";
  #webInterim = "";
  #webCancelled = false;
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

    // The browser's Web Speech API needs no server setup and recognises live in the tab/OS;
    // fall back to the server/on-device capture path when it is unavailable.
    const Recognition = webSpeechRecognition();
    if (Recognition) {
      this.#startWebSpeech(Recognition);
      return;
    }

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

  #startWebSpeech(Recognition: WebSpeechRecognitionConstructor): void {
    let recognition: WebSpeechRecognition;
    try {
      recognition = new Recognition();
    } catch (error) {
      this.#reset();
      this.#options.onError(
        error instanceof Error ? error.message : "could not start speech recognition",
      );
      return;
    }
    this.#recognition = recognition;
    this.#webFinal = "";
    this.#webInterim = "";
    this.#webCancelled = false;
    recognition.lang =
      this.#options.language ||
      document.documentElement.lang ||
      navigator.language ||
      "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => {
      if (this.#recognition === recognition && this.#state === "starting") {
        this.#startedAt = performance.now();
        this.#setState("recording");
      }
    };
    recognition.onresult = (event) => {
      if (this.#recognition !== recognition) return;
      let finalText = "";
      let interimText = "";
      for (let index = 0; index < event.results.length; index++) {
        const result = event.results[index];
        const transcript = result?.[0]?.transcript?.trim() ?? "";
        if (!transcript) continue;
        if (result?.isFinal) {
          finalText = finalText ? `${finalText} ${transcript}` : transcript;
        } else {
          interimText = interimText ? `${interimText} ${transcript}` : transcript;
        }
      }
      this.#webFinal = finalText;
      this.#webInterim = interimText;
    };
    recognition.onerror = (event) => {
      if (this.#recognition !== recognition) return;
      if (this.#webCancelled || event.error === "aborted") return;
      this.#recognition = null;
      this.#reset();
      if (event.error === "no-speech") this.#options.onEmpty?.();
      else this.#options.onError(webSpeechErrorMessage(event.error));
    };
    recognition.onend = () => {
      if (this.#recognition !== recognition) return;
      this.#recognition = null;
      if (this.#webCancelled) return;
      const text = (this.#webFinal || this.#webInterim).trim();
      this.#reset();
      if (text) this.#options.onTranscript(text);
      else this.#options.onEmpty?.();
    };
    try {
      recognition.start();
    } catch (error) {
      this.#recognition = null;
      this.#reset();
      this.#options.onError(
        error instanceof Error ? error.message : "could not start speech recognition",
      );
    }
  }

  async finish(): Promise<void> {
    if (this.#recognition) {
      if (this.#state !== "recording") return;
      this.#setState("transcribing");
      this.#recognition.stop();
      return;
    }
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
      this.#options.onError(
        error instanceof Error ? error.message : "transcription failed",
      );
    } finally {
      this.#reset();
    }
  }

  cancel(): void {
    if (this.#state === "idle") return;
    if (this.#recognition) {
      const recognition = this.#recognition;
      this.#recognition = null;
      this.#webCancelled = true;
      try {
        recognition.abort();
      } catch {
        // Already ended.
      }
    }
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
