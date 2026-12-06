import { Show } from "solid-js";
import { Icon } from "./Icon.tsx";

interface Props {
  logoSvg?: string;
  class?: string;
  fallbackClass?: string;
}

export function SpaceLogo(props: Props) {
  return (
    <Show
      when={props.logoSvg}
      fallback={<Icon class={props.fallbackClass ?? "text-white"} name="home" />}
    >
      <img src={props.logoSvg} alt="" class={props.class} />
    </Show>
  );
}
