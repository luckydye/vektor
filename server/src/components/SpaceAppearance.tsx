import { Show } from "solid-js";
import { BadgeEditor } from "./BadgeEditor.tsx";

interface Props {
  name: string;
  brandColor: string;
  logo: string;
  onUpdateBrandColor?: (value: string) => void;
  onUpdateLogo?: (value: string) => void;
}

export function SpaceAppearance(props: Props) {
  return (
    <BadgeEditor
      preview={
        <div
          class="flex h-full w-full items-center justify-center overflow-hidden rounded-lg"
          classList={{ "ring-line ring-1 ring-inset": !props.logo }}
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
      }
      image={props.logo}
      onUpdateImage={(logo) => props.onUpdateLogo?.(logo)}
      color={props.brandColor}
      onUpdateColor={(color) => props.onUpdateBrandColor?.(color)}
    />
  );
}
