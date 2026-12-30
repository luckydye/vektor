import "@atrium-ui/elements/popover";
import { createSignal, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { imageFileAsDataUrl } from "#utils/image.ts";
import { ColorPickerPanel } from "./ColorPickerPanel.tsx";

interface Props {
  name: string;
  brandColor: string;
  logo: string;
  onUpdateBrandColor?: (value: string) => void;
  onUpdateLogo?: (value: string) => void;
}

export function SpaceAppearance(props: Props) {
  const t = useTranslation();
  const [imageError, setImageError] = createSignal("");

  async function handleImageUpload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    try {
      props.onUpdateLogo?.(await imageFileAsDataUrl(file));
      setImageError("");
    } catch (error) {
      setImageError(
        error instanceof Error ? error.message : t("Failed to read image file"),
      );
    } finally {
      input.value = "";
    }
  }

  return (
    <div class="grid @lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] grid-cols-1 items-start gap-4">
      <div class="flex items-center gap-3.5">
        <div
          class="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-card"
          classList={{ "ring-1 ring-line ring-inset": !props.logo }}
          style={props.logo ? undefined : { "background-color": props.brandColor }}
        >
          <Show
            when={props.logo}
            fallback={
              <span class="select-none font-bold text-size-large text-white">
                {(props.name || "?")[0].toUpperCase()}
              </span>
            }
          >
            <img src={props.logo} alt="" class="h-full w-full object-contain" />
          </Show>
        </div>

        <div>
          <p class="font-medium text-ink text-ui-sm">{t("Icon")}</p>
          <div class="mt-1.5 flex items-center gap-1.5">
            <label class="button-secondary button-small cursor-pointer focus-within:ring-2 focus-within:ring-accent/30">
              <input
                type="file"
                accept="image/svg+xml,image/png,image/jpeg"
                class="sr-only"
                onChange={(event) => void handleImageUpload(event)}
              />
              {props.logo ? t("Change image") : t("Upload image")}
            </label>
            <Show when={props.logo}>
              <button
                type="button"
                class="button-ghost button-small"
                onClick={() => {
                  setImageError("");
                  props.onUpdateLogo?.("");
                }}
              >
                {t("Remove")}
              </button>
            </Show>
          </div>
          <Show when={imageError()}>
            <p class="form-error mt-2">{imageError()}</p>
          </Show>
        </div>
      </div>

      <div>
        <p class="font-medium text-ink text-ui-sm">{t("Color")}</p>
        <div class="mt-1.5">
          <a-popover-trigger showdelay="0" hidedelay="100" class="inline-flex">
            <button
              slot="trigger"
              type="button"
              class="button-secondary button-small gap-2"
              aria-label={t("Color")}
            >
              <span
                class="h-3.5 w-3.5 shrink-0 rounded-full ring-1 ring-ink/15"
                style={{ "background-color": props.brandColor }}
                aria-hidden="true"
              />
              <span class="font-mono text-ink-muted text-ui-xs uppercase">
                {props.brandColor}
              </span>
            </button>

            <a-popover class="group" placements="bottom-start,top-start">
              <div class="w-max py-1.5 opacity-0 transition-opacity duration-100 group-[&[enabled]]:opacity-100">
                <div class="surface-menu origin-top-left scale-95 rounded-panel p-2.5 transition-all duration-150 group-[&[enabled]]:scale-100">
                  <ColorPickerPanel
                    value={props.brandColor}
                    onUpdateValue={(color) => props.onUpdateBrandColor?.(color)}
                  />
                </div>
              </div>
            </a-popover>
          </a-popover-trigger>
        </div>
      </div>
    </div>
  );
}
