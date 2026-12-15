import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { androidAssistant } from "#utils/nativeApp.ts";
import { AndroidAssistantPreferences } from "./AndroidAssistantPreferences.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";

export function MobileAppPreferences() {
  const t = useTranslation();
  const bridge = () =>
    typeof window === "undefined" ? undefined : window.vektorLocation;
  const target = () => {
    if (typeof window === "undefined") return null;
    try {
      const stored = localStorage.getItem("vektor:places:target");
      if (!stored) return null;
      const parsed = JSON.parse(stored) as { spaceId?: unknown; documentId?: unknown };
      return typeof parsed.spaceId === "string" && typeof parsed.documentId === "string"
        ? parsed
        : null;
    } catch {
      return null;
    }
  };
  const [available, setAvailable] = createSignal(Boolean(bridge()));
  const [background, setBackground] = createSignal(bridge()?.background ?? false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [assistantAvailable, setAssistantAvailable] = createSignal(false);

  const changed = (event: Event) => {
    setBackground((event as CustomEvent<boolean>).detail);
  };

  const ready = () => {
    const current = bridge();
    setAvailable(Boolean(current));
    setBackground(current?.background ?? false);
    if (current?.background && !target()) {
      current.setBackground(false);
      setProblem(t("Open the places map once, so the app knows where to record."));
    }
  };

  const setEnabled = (enabled: boolean) => {
    if (enabled && !target()) {
      setProblem(t("Open the places map once, so the app knows where to record."));
      return;
    }
    setProblem(null);
    bridge()?.setBackground(enabled);
  };

  const checkAssistant = () => setAssistantAvailable(Boolean(androidAssistant()));

  onMount(() => {
    ready();
    checkAssistant();
    window.addEventListener("vektor-location-ready", ready);
    window.addEventListener("vektor-location-background", changed);
    window.addEventListener("vektor-assistant-ready", checkAssistant);
  });
  onCleanup(() => {
    window.removeEventListener("vektor-location-ready", ready);
    window.removeEventListener("vektor-location-background", changed);
    window.removeEventListener("vektor-assistant-ready", checkAssistant);
  });

  return (
    <section>
      <div class="mb-3">
        <h2 class="font-semibold text-foreground text-size-medium">{t("Mobile App")}</h2>
        <p class="mt-1 text-neutral-500 text-size-small">
          {t("Settings for the Vektor app on this device.")}
        </p>
      </div>
      <div class="flex items-center justify-between gap-4 rounded-lg border border-neutral-200 bg-background p-3">
        <div class="min-w-0">
          <p class="font-medium text-foreground text-size-small">
            {t("Track location in the background")}
          </p>
          <p class="mt-0.5 text-label text-neutral-500">
            {t(
              "Records your position into the places map you last opened, also while Vektor is in the background.",
            )}
          </p>
        </div>
        <SwitchToggle
          value={background()}
          disabled={!available()}
          ariaLabel={t("Track location in the background")}
          onInput={setEnabled}
        />
      </div>
      <Show when={problem()}>
        <p class="mt-2 text-red-600 text-size-small">{problem()}</p>
      </Show>
      <Show when={assistantAvailable()}>
        <AndroidAssistantPreferences />
      </Show>
    </section>
  );
}
