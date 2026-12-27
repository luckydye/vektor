import { onCleanup, onMount } from "solid-js";
import { mirrorAssistantTarget } from "#utils/androidAssistant.ts";

/**
 * Copies the chosen assistant bot to the native side, where the system assistant overlay
 * (`AssistantSession`) reads it: it runs in its own process and cannot see the page's storage.
 */
export function AndroidAssistantLauncher() {
  onMount(() => {
    mirrorAssistantTarget();
    window.addEventListener("vektor-assistant-ready", mirrorAssistantTarget);
    onCleanup(() =>
      window.removeEventListener("vektor-assistant-ready", mirrorAssistantTarget),
    );
  });

  return null;
}
