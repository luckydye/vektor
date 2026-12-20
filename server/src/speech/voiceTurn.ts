import { createPhraseSplitter } from "./phrases.ts";
import { speechLanguage, synthesize } from "./piper.ts";

/**
 * A spoken turn: the reply is voiced phrase by phrase while it streams. Phrases are synthesised
 * as soon as they are cut, concurrently, and sent in order so the listener hears the first
 * words as early as possible.
 */

/** Instructions for the bot on a voice turn in `tag`'s language. */
export function voiceTurnContext(tag: string): string {
  const language =
    new Intl.DisplayNames(["en"], { type: "language" }).of(speechLanguage(tag)) ?? tag;
  return [
    "Voice assistant turn: the reply appears in a small card and is read aloud.",
    "Give a direct answer in at most two short sentences (under 25 words). Do not explain limitations at length, do not list options, and do not offer follow-ups.",
    "Every reply must begin with plain text before any tool call: never send a tool call with no text before it. First write one short sentence saying what you are about to do. When the user says goodbye, thanks and is done, or asks to stop or end the conversation, call end_voice_session with your short goodbye in its goodbye argument instead of writing a separate reply.",
    `The user spoke ${language}: answer in ${language}, even when documents or tools are in another language.`,
    "Write plain sentences without lists or code. When showing a photo, visual, or structured summary (weather, schedule, stats), you may include a Markdown image ![alt](url) or a compact ```ui block — the screen renders it while only your spoken text is read aloud.",
  ].join(" ");
}

export type VoiceSpeaker = {
  /** Streamed reply text. */
  text(chunk: string): void;
  /** A tool started; `kind` is its ACP kind (`search`, `read`, `edit`, …). */
  tool(kind: string): void;
  /** Speaks the rest of the reply and resolves once all of it has been sent. */
  finish(): Promise<void>;
  /** Stops synthesising; nothing more is sent. */
  cancel(): void;
};

/**
 * Voices a reply in `voice`, handing each phrase's WAV to `send` in order. Synthesis requests
 * start immediately and run in parallel; only sending waits for the previous phrase.
 */
export function createVoiceSpeaker(
  tag: string,
  voice: string,
  send: (wav: Uint8Array) => void,
): VoiceSpeaker {
  const splitter = createPhraseSplitter();
  const abort = new AbortController();
  let queue: Promise<void> = Promise.resolve();
  let failure: unknown = null;

  function speak(phrase: string) {
    if (!phrase) return;
    // Start the request now; `queue` only serialises the sending order. Rejections are always
    // consumed here, including when the turn is cancelled before the phrase would be sent.
    const audio = synthesize(phrase, voice, abort.signal).then(
      (wav) => ({ wav, error: null as unknown }),
      (error: unknown) => ({ wav: null, error }),
    );
    queue = queue.then(async () => {
      const result = await audio;
      if (failure !== null || abort.signal.aborted) return;
      if (result.error !== null) {
        failure = result.error;
        return;
      }
      send(result.wav as Uint8Array);
    });
  }

  return {
    text(chunk) {
      for (const phrase of splitter.push(chunk)) speak(phrase);
    },
    tool() {
      // What the bot wrote before the tool is all it says for a while.
      speak(splitter.flush());
    },
    async finish() {
      speak(splitter.flush());
      await queue;
      if (failure !== null) throw failure;
    },
    cancel() {
      abort.abort();
    },
  };
}
