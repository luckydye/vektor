import type { JSX } from "solid-js";
import { cn } from "#utils/cn.ts";
import "@atrium-ui/elements/list";

interface Props {
  onClick: (event: Event) => void;
  selected?: boolean;
  tone?: "default" | "danger";
  class?: string;
  children?: JSX.Element;
}

export function ContextMenuItem(props: Props) {
  return (
    <a-list-item
      class={cn("group", props.class)}
      attr:aria-selected={props.selected ? "true" : undefined}
    >
      <button
        type="button"
        on:click={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.onClick(event);
        }}
        class={cn(
          "menu-item group-aria-selected:bg-surface-selected group-aria-selected:text-ink",
          props.tone === "danger" && "menu-item-danger",
        )}
      >
        {props.children}
      </button>
    </a-list-item>
  );
}
