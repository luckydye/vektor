import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useBotChannels } from "#composeables/useBotChannels.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import {
  type AndroidAssistantTarget,
  readAssistantTarget,
  writeAssistantTarget,
} from "#utils/androidAssistant.ts";
import {
  androidAssistant,
  type AndroidAssistantStatus,
} from "#utils/nativeApp.ts";
import { Button } from "./Button.tsx";

export function AndroidAssistantPreferences() {
  const t = useTranslation();
  const { currentSpace } = useSpace();
  const channels = useBotChannels();
  const [status, setStatus] = createSignal<AndroidAssistantStatus | null>(
    androidAssistant()?.status ?? null,
  );
  const [target, setTarget] = createSignal<AndroidAssistantTarget | null>(null);

  const bots = createMemo(() =>
    (channels() ?? []).filter((channel) => !channel.archived),
  );
  const selectedBotId = () => {
    const saved = target();
    const space = currentSpace();
    return saved && space && saved.spaceId === space.id ? saved.botId : "";
  };

  function handleStatus(event: Event) {
    setStatus((event as CustomEvent<AndroidAssistantStatus>).detail);
  }

  function selectBot(botId: string) {
    const space = currentSpace();
    const bot = bots().find((candidate) => candidate.id === botId);
    if (!space || !bot) return;
    const next: AndroidAssistantTarget = {
      spaceId: space.id,
      spaceSlug: space.slug,
      botId: bot.id,
      title: bot.title,
    };
    writeAssistantTarget(next);
    setTarget(next);
  }

  onMount(() => {
    setTarget(readAssistantTarget());
    const bridge = androidAssistant();
    if (bridge) {
      setStatus(bridge.status);
      bridge.refreshStatus();
    }
    window.addEventListener("vektor-assistant-status", handleStatus);
    onCleanup(() => window.removeEventListener("vektor-assistant-status", handleStatus));
  });

  return (
    <section class="mt-6">
      <div class="mb-3">
        <h2 class="font-semibold text-foreground text-size-medium">
          {t("Android Assistant")}
        </h2>
        <p class="mt-1 text-neutral-500 text-size-small">
          {t(
            "Use Vektor as your phone's assistant. Pressing the assistant button on Android or a Bluetooth headset starts listening, sends your request to the selected bot and reads the answer aloud.",
          )}
        </p>
      </div>

      <div class="space-y-3 rounded-lg border border-neutral-200 bg-background p-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <p class="font-medium text-foreground text-size-small">
              {t("Default assistant")}
            </p>
            <Show
              when={status()}
              fallback={
                <p class="mt-0.5 text-label text-neutral-500">{t("Checking…")}</p>
              }
            >
              {(current) => (
                <Show
                  when={current().available}
                  fallback={
                    <p class="mt-0.5 text-label text-neutral-500">
                      {t("Android's assistant role is not available on this device.")}
                    </p>
                  }
                >
                  <Show
                    when={current().held}
                    fallback={
                      <p class="mt-0.5 text-label text-neutral-500">
                        {t(
                          "Vektor is not your default assistant yet. Android will ask to switch when you continue.",
                        )}
                      </p>
                    }
                  >
                    <p class="mt-0.5 text-label text-green-600">
                      {t("Vektor is your default assistant.")}
                    </p>
                  </Show>
                </Show>
              )}
            </Show>
          </div>
          <Show when={status()?.available && !status()?.held}>
            <Button
              size="small"
              text={t("Make Vektor your default assistant")}
              onClick={() => androidAssistant()?.requestRole()}
            />
          </Show>
        </div>

        <div class="border-neutral-100 border-t pt-3">
          <label class="block">
            <span class="font-medium text-foreground text-size-small">
              {t("Assistant bot")}
            </span>
            <span class="mt-0.5 block text-label text-neutral-500">
              {t("Choose the bot the voice assistant talks to in the current space.")}
            </span>
            <select
              aria-label={t("Assistant bot")}
              value={selectedBotId()}
              disabled={bots().length === 0}
              onChange={(event) => selectBot(event.currentTarget.value)}
              class="focus-ring mt-2 w-full rounded-md border border-neutral-200 bg-background px-3 py-1.5 text-size-medium"
            >
              <option value="" disabled>
                {bots().length === 0
                  ? t("No bots in this space yet.")
                  : t("Choose a bot")}
              </option>
              <For each={bots()}>
                {(bot) => <option value={bot.id}>{bot.title}</option>}
              </For>
            </select>
          </label>
          <Show when={target() && target()?.spaceId !== currentSpace()?.id}>
            <p class="mt-2 text-label text-neutral-500">
              {t("The assistant currently uses {name}. Switch spaces to change it.").replace(
                "{name}",
                target()?.title ?? "",
              )}
            </p>
          </Show>
          <p class="mt-2 text-label text-neutral-500">
            {t("Switch spaces to pick a bot from another space.")}
          </p>
        </div>
      </div>
    </section>
  );
}
