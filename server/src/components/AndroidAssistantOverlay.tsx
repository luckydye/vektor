import { Match, Show, Switch } from "solid-js";
import { Portal } from "solid-js/web";
import type { AndroidAssistantState } from "#composeables/useAndroidAssistantSession.ts";
import { useOptionalTranslation } from "#composeables/useTranslation.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";

interface Props {
  state: AndroidAssistantState;
  onCancel: () => void;
}

export function AndroidAssistantOverlay(props: Props) {
  const t = useOptionalTranslation();

  const title = () => {
    switch (props.state.phase) {
      case "starting":
        return t("Starting microphone…");
      case "listening":
        return t("Listening…");
      case "transcribing":
        return t("Transcribing…");
      case "thinking":
        return t("Thinking…");
      case "speaking":
        return t("Speaking…");
      case "error":
        return t("Voice assistant");
      default:
        return "";
    }
  };

  return (
    <Show when={props.state.phase !== "idle"}>
      <Portal>
        <div class="pointer-events-none fixed inset-x-0 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-50 flex justify-center px-4">
          <div
            role="status"
            aria-live="polite"
            class="pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-2xl border border-line bg-surface p-4 text-ink shadow-e4"
          >
            <div
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-neutral-700"
              classList={{
                "bg-red-50 text-red-600": props.state.phase === "error",
              }}
            >
              <Switch fallback={<Icon name="microphone" class="h-4 w-4" />}>
                <Match
                  when={
                    props.state.phase === "starting" ||
                    props.state.phase === "listening"
                  }
                >
                  <Icon name="microphone" class="h-4 w-4 animate-pulse" />
                </Match>
                <Match
                  when={
                    props.state.phase === "transcribing" ||
                    props.state.phase === "thinking"
                  }
                >
                  <Icon name="spinner" class="h-4 w-4 animate-spin" />
                </Match>
                <Match when={props.state.phase === "speaking"}>
                  <Icon name="agent-chat" class="h-4 w-4" />
                </Match>
                <Match when={props.state.phase === "error"}>
                  <Icon name="alert-circle" class="h-4 w-4" />
                </Match>
              </Switch>
            </div>
            <div class="min-w-0 flex-1">
              <p class="font-medium text-foreground text-size-small">{title()}</p>
              <Show when={props.state.transcript}>
                <p class="mt-0.5 line-clamp-2 text-label text-neutral-500">
                  {props.state.transcript}
                </p>
              </Show>
              <Show when={props.state.message}>
                <p
                  class="mt-0.5 text-label text-neutral-500"
                  classList={{ "text-red-600": props.state.phase === "error" }}
                >
                  {props.state.message}
                </p>
              </Show>
            </div>
            <Button
              variant="ghost"
              size="small"
              icon="cancel"
              ariaLabel={t("Cancel")}
              onClick={() => props.onCancel()}
            />
          </div>
        </div>
      </Portal>
    </Show>
  );
}
