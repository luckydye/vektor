import { androidAssistant } from "#utils/nativeApp.ts";

export interface AndroidAssistantTarget {
  spaceId: string;
  spaceSlug: string;
  botId: string;
  title: string;
}

const TARGET_KEY = "vektor:androidAssistant:target";
const START_KEY = "vektor:androidAssistant:start";

/** Extra instruction for voice turns: shown in a small card and read aloud. */
export const ANDROID_VOICE_ASSISTANT_CONTEXT =
  "Voice assistant turn: the reply appears in a small card and is read aloud. Answer only what was asked, in as few words as possible, with no extra details, explanations, or tangents (no TMI).";

function isTarget(value: unknown): value is AndroidAssistantTarget {
  if (!value || typeof value !== "object") return false;
  const target = value as Record<string, unknown>;
  return (
    typeof target.spaceId === "string" &&
    typeof target.spaceSlug === "string" &&
    typeof target.botId === "string" &&
    typeof target.title === "string"
  );
}

export function readAssistantTarget(): AndroidAssistantTarget | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = localStorage.getItem(TARGET_KEY);
    if (!stored) return null;
    const parsed: unknown = JSON.parse(stored);
    return isTarget(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeAssistantTarget(target: AndroidAssistantTarget): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(TARGET_KEY, JSON.stringify(target));
  } catch {}
  mirrorAssistantTarget();
}

/** Copies the stored target to the Android app, where the system assistant overlay reads it. */
export function mirrorAssistantTarget(): void {
  const target = readAssistantTarget();
  if (target) window.vektorAndroid?.setAssistantTarget(JSON.stringify(target));
}

/** Opens the target bot and asks its channel to start a voice turn on the next page. */
export function requestAssistantStart(botId: string): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(START_KEY, botId);
  } catch {}
  window.dispatchEvent(new CustomEvent("vektor-assistant-start", { detail: botId }));
}

/** Consumes the pending voice turn when it belongs to `botId`. */
export function consumeAssistantStart(botId: string): string | null {
  if (typeof window === "undefined" || !androidAssistant()) return null;
  try {
    const pending = sessionStorage.getItem(START_KEY);
    if (pending !== botId) return null;
    sessionStorage.removeItem(START_KEY);
    return pending;
  } catch {
    return null;
  }
}

/** Readable text for TTS, stripped of Markdown syntax and fenced code. */
export function assistantSpeechText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
