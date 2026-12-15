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
    "Answer only what was asked, in as few words as possible, with no extra details, explanations, or tangents.",
    "Before using any tool, first write one short sentence saying what you are about to do.",
    `The user spoke ${language}: answer in ${language}, even when documents or tools are in another language.`,
    "Write plain sentences without Markdown, lists, or code.",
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
    // Start the request now; `queue` only serialises the sending order.
    const audio = synthesize(phrase, voice, abort.signal);
    queue = queue.then(async () => {
      if (failure !== null || abort.signal.aborted) return;
      try {
        send(await audio);
      } catch (error) {
        if (!abort.signal.aborted) failure = error;
      }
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
