/**
 * Voices offered in Preferences for the voice assistant. Each id maps to a Piper voice and
 * tuning parameters (see `synthesize` in `piper.ts`). English presets only; other languages
 * use the host's configured default.
 */

export const ASSISTANT_VOICE_PREFERENCE = "user:assistantVoice";

export const assistantVoiceOptions = [
  {
    id: "libritts",
    label: "LibriTTS — US male",
    description: "Natural, clear US male voice",
    language: "en",
    spec: "en_US-libritts_r-medium#0",
  },
  {
    id: "alan",
    label: "Alan — British male (faster)",
    description: "Clear British male voice, slightly faster",
    language: "en",
    spec: "en_GB-alan-medium?length_scale=0.85",
  },
  {
    id: "ryan",
    label: "Ryan — US male (warm)",
    description: "Calm, warm US male voice",
    language: "en",
    spec: "en_US-ryan-high?length_scale=1.05&noise_scale=0.5&noise_w_scale=0.7",
  },
] as const;

export type AssistantVoiceId = (typeof assistantVoiceOptions)[number]["id"];

export const DEFAULT_ASSISTANT_VOICE: AssistantVoiceId = "libritts";

export function isAssistantVoiceId(value: unknown): value is AssistantVoiceId {
  return assistantVoiceOptions.some((option) => option.id === value);
}

/** The Piper voice spec for a preferred voice id, or null when it doesn't speak `languageTag`. */
export function assistantVoiceSpec(
  languageTag: string,
  preferred: string | null | undefined,
): string | null {
  if (!preferred) return null;
  const option = assistantVoiceOptions.find((candidate) => candidate.id === preferred);
  if (!option) return null;
  const primary = languageTag.split(/[-_]/)[0]?.toLowerCase() ?? "";
  return option.language === primary ? option.spec : null;
}
