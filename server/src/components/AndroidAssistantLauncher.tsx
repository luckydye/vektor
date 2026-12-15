import { onCleanup, onMount } from "solid-js";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import {
  mirrorAssistantTarget,
  readAssistantTarget,
  requestAssistantStart,
} from "#utils/androidAssistant.ts";
import { androidAssistant } from "#utils/nativeApp.ts";

/**
 * Routes native assistant invocations to the configured bot channel. The system launches
 * Vektor, this consumes the invocation and either starts the channel in place or navigates to
 * it; the pending start survives the navigation in sessionStorage.
 */
export function AndroidAssistantLauncher() {
  const toast = useToast();
  const t = useTranslation();

  function handleInvocation() {
    const bridge = androidAssistant();
    if (!bridge) return;
    if (!bridge.takeInvocation()) return;
    const target = readAssistantTarget();
    if (!target) {
      toast.show(t("Choose an assistant bot in Settings > Mobile App."), "error");
      return;
    }
    const path = `/${target.spaceSlug}/bots/${target.botId}`;
    const current = window.location.pathname.replace(/\/+$/, "");
    requestAssistantStart(target.botId);
    if (current !== path) window.location.assign(path);
  }

  onMount(() => {
    mirrorAssistantTarget();
    const ready = () => {
      if (!androidAssistant()) return;
      handleInvocation();
    };
    window.addEventListener("vektor-assistant-invoke", handleInvocation);
    window.addEventListener("vektor-assistant-ready", ready);
    ready();
    onCleanup(() => {
      window.removeEventListener("vektor-assistant-invoke", handleInvocation);
      window.removeEventListener("vektor-assistant-ready", ready);
    });
  });

  return null;
}
