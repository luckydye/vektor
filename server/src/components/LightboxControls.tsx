import { Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  url: string;
  filename: string;
  hasPrevious: boolean;
  hasNext: boolean;
  onStep: (offset: number) => void;
  onClose: () => void;
}

/** The buttons around an `a-lightbox` image. They use `on:click` because the lightbox stops delegated clicks. */
export function LightboxControls(props: Props) {
  const t = useTranslation();
  return (
    <div slot="content" class="pointer-events-none fixed inset-0">
      <div class="absolute top-[calc(0.875rem+var(--safe-area-top)+var(--titlebar-height))] right-4 flex items-center gap-2">
        <a
          href={props.url}
          download={props.filename}
          class="button-overlay"
          aria-label={t("Download")}
          title={t("Download")}
        >
          <Icon name="download" />
        </a>
        <button
          type="button"
          class="button-overlay"
          on:click={() => props.onClose()}
          aria-label={t("Close")}
          title={t("Close")}
        >
          <Icon name="add" class="rotate-45" />
        </button>
      </div>
      <Show when={props.hasPrevious}>
        <button
          type="button"
          class="button-overlay absolute top-1/2 left-4 -translate-y-1/2"
          on:click={() => props.onStep(-1)}
          aria-label={t("Previous image")}
          title={t("Previous image")}
        >
          <Icon name="chevron-left-thin" />
        </button>
      </Show>
      <Show when={props.hasNext}>
        <button
          type="button"
          class="button-overlay absolute top-1/2 right-4 -translate-y-1/2"
          on:click={() => props.onStep(1)}
          aria-label={t("Next image")}
          title={t("Next image")}
        >
          <Icon name="chevron-right-thin" />
        </button>
      </Show>
    </div>
  );
}
