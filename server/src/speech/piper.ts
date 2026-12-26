import { config } from "#config";

/**
 * Speech synthesis through a Piper HTTP server (`python -m piper.http_server`), which keeps its
 * voices loaded and answers `POST /synthesize` with a WAV file.
 *
 *   VEKTOR_SPEECH_URL=http://127.0.0.1:5150
 *   VEKTOR_SPEECH_VOICES=en=en_US-libritts_r-medium#0,de=de_DE-thorsten-high
 *
 * Voices are keyed by language (the primary subtag of a BCP 47 tag); a language without a voice
 * cannot be spoken on this host. A multi-speaker voice takes an optional `#speaker` suffix
 * (a speaker id or name from its config), and optional synthesis overrides can follow `?` as
 * query parameters, e.g. `en_GB-alan-medium?length_scale=0.85`.
 */
export function speechVoices(): Map<string, string> {
  const voices = new Map<string, string>();
  for (const entry of (config().SPEECH_VOICES ?? "").split(",")) {
    if (!entry.trim()) continue;
    const [language, voice] = entry.split("=").map((part) => part.trim());
    if (!language || !voice) {
      throw new Error(`VEKTOR_SPEECH_VOICES entry "${entry}" is not language=voice`);
    }
    voices.set(language.toLowerCase(), voice);
  }
  return voices;
}

/** The primary language subtag of a BCP 47 tag: `de-AT` → `de`. */
export function speechLanguage(tag: string): string {
  return tag.split(/[-_]/)[0]?.toLowerCase() ?? "";
}

/** The Piper voice for `tag`'s language, or null when this host cannot speak it. */
export function speechVoice(tag: string): string | null {
  if (!config().SPEECH_URL?.trim()) return null;
  return speechVoices().get(speechLanguage(tag)) ?? null;
}

let warmed = false;

/**
 * Loads every configured voice into Piper ahead of time. Piper loads each voice on first use,
 * which would otherwise add about a second to the first reply in that language.
 */
export async function warmSpeechVoices(): Promise<void> {
  if (warmed || !config().SPEECH_URL?.trim()) return;
  warmed = true;
  await Promise.allSettled(
    [...speechVoices().values()].map((voice) =>
      synthesize("Hallo.", voice, AbortSignal.timeout(30_000)),
    ),
  );
}

/** `text` spoken by `voice`, as a WAV file (16-bit mono PCM). */
export async function synthesize(
  text: string,
  voice: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const url = config().SPEECH_URL?.trim();
  if (!url) throw new Error("VEKTOR_SPEECH_URL is not set");
  const queryAt = voice.indexOf("?");
  const base = queryAt === -1 ? voice : voice.slice(0, queryAt);
  const query = queryAt === -1 ? null : new URLSearchParams(voice.slice(queryAt + 1));
  const hash = base.indexOf("#");
  const model = hash === -1 ? base : base.slice(0, hash);
  const speaker = hash === -1 ? null : base.slice(hash + 1).trim();
  const body: Record<string, unknown> = { text, voice: model };
  if (speaker) {
    if (/^\d+$/.test(speaker)) body.speaker_id = Number(speaker);
    else body.speaker = speaker;
  }
  for (const key of [
    "length_scale",
    "noise_scale",
    "noise_w_scale",
    "sentence_silence",
  ]) {
    const raw = query?.get(key);
    if (raw === null || raw === undefined) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) body[key] = value;
  }
  const response = await fetch(new URL("/synthesize", url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    throw new Error(
      `Speech synthesis failed (${response.status}): ${await response.text()}`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}
