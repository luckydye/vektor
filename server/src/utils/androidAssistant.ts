export interface AndroidAssistantTarget {
  spaceId: string;
  spaceSlug: string;
  botId: string;
  title: string;
}

const TARGET_KEY = "vektor:androidAssistant:target";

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
