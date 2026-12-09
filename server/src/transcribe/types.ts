/** Result of transcribing one recording. */
export interface TranscriptionResult {
  /** Recognised text, already trimmed and without trailing whitespace. */
  text: string;
  /** Detected language code, when the engine reports one. */
  language: string | null;
  /** Length of the submitted audio. */
  durationMs: number;
  /** Wall-clock time spent inside the engine. */
  processingMs: number;
  /** Identifier of the model that produced the text. */
  model: string;
}

export interface TranscriptionInput {
  /** Mono float samples in the -1..1 range, at `sampleRate`. */
  samples: Float32Array;
  sampleRate: number;
  /** Optional language hint. Engines that detect language ignore it. */
  language?: string;
}

export interface Transcriber {
  /** Model identifier reported back to clients. */
  readonly model: string;
  /** Whether this deployment can transcribe at all. */
  readonly available: boolean;
  transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
}

/** The deployment has no transcription engine configured. */
export class TranscriberUnavailableError extends Error {
  constructor(message = "Transcription is not configured on this server") {
    super(message);
    this.name = "TranscriberUnavailableError";
  }
}

/** The engine was configured but could not produce a result. */
export class TranscriptionFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TranscriptionFailedError";
  }
}

/** The submitted audio is empty or longer than the deployment allows. */
export class TranscriptionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptionRejectedError";
  }
}
