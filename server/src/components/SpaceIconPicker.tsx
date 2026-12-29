import { createSignal, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { imageFileAsDataUrl } from "#utils/image.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  /** What the space shows without an upload. */
  defaultImage: string;
  /** The uploaded image; empty without one. */
  image: string;
  onUpdateImage: (value: string) => void;
  /** Hides that the icon can be changed. */
  locked: boolean;
}

export function SpaceIconPicker(props: Props) {
  const t = useTranslation();
  const [error, setError] = createSignal("");

  async function handleUpload(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    try {
      props.onUpdateImage(await imageFileAsDataUrl(file));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Failed to read image file"));
    } finally {
      input.value = "";
    }
  }

  const badgeClass =
    "absolute -right-1.5 -bottom-1.5 flex h-7 w-7 items-center justify-center rounded-full border border-line bg-surface text-ink-muted shadow-e1 transition-[color,opacity]";

  return (
    <div class="flex flex-col items-center">
      <div class="relative h-[6.25rem] w-[6.25rem]">
        <label
          data-tooltip={props.image ? t("Change image") : t("Upload image")}
          class="group/icon block h-full w-full cursor-pointer rounded-[1.5rem] transition-transform focus-within:ring-2 focus-within:ring-accent active:scale-95"
        >
          <input
            type="file"
            accept="image/svg+xml,image/png,image/jpeg"
            aria-label={props.image ? t("Change image") : t("Upload image")}
            class="sr-only"
            onChange={(event) => void handleUpload(event.currentTarget)}
          />
          <img
            src={props.image || props.defaultImage}
            alt=""
            class="h-full w-full rounded-[1.5rem] object-cover shadow-e3"
          />
          <Show when={!props.image}>
            <span
              class={`${badgeClass} group-hover/icon:text-ink`}
              classList={{ "opacity-0": props.locked }}
            >
              <Icon class="h-4 w-4" name="edit-entry" />
            </span>
          </Show>
        </label>
        <Show when={props.image}>
          <button
            type="button"
            data-tooltip={t("Remove")}
            aria-label={t("Remove")}
            class={`${badgeClass} cursor-pointer hover:text-ink`}
            classList={{ "opacity-0": props.locked }}
            onClick={() => props.onUpdateImage("")}
          >
            <Icon class="h-4 w-4" name="cancel" />
          </button>
        </Show>
      </div>
      <Show when={error()}>
        <p class="form-error mt-4">{error()}</p>
      </Show>
    </div>
  );
}
