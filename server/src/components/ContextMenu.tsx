import { type JSX, Show } from "solid-js";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";
import "@atrium-ui/elements/popover";
import "@atrium-ui/elements/list";
import { useTranslation } from "#composeables/useTranslation.ts";

interface Props {
  children?: JSX.Element;
  ariaLabel?: string;
  placements?: string;
  triggerVariant?: "secondary" | "outline" | "ghost";
  triggerClass?: string;
  trigger?: JSX.Element;
  class?: string;
  ref?: (trigger: ContextMenuHandle) => void;
}

export type ContextMenuHandle = HTMLElement & { show(): void; hide(): void };

export function ContextMenuSeparator() {
  return <div class="my-1 h-px bg-line" />;
}

function menuOrigin(placements = "bottom-end"): string {
  const preferredPlacement = placements.split(",", 1)[0]?.trim();
  switch (preferredPlacement) {
    case "bottom-start":
    case "right-start":
      return "origin-top-left";
    case "top-start":
      return "origin-bottom-left";
    case "top-end":
    case "left-end":
      return "origin-bottom-right";
    case "right-end":
      return "origin-bottom-left";
    case "left-start":
    case "bottom-end":
    default:
      return "origin-top-right";
  }
}

export function ContextMenu(props: Props) {
  const t = useTranslation();

  function handleSubmit(event: Event) {
    const detail = (event as CustomEvent<{ selected?: HTMLElement }>).detail;
    detail?.selected?.querySelector("button")?.click();
  }

  return (
    <a-popover-trigger
      ref={(element: HTMLElement) => props.ref?.(element as ContextMenuHandle)}
      class={`group relative z-10 ${props.class ?? "flex-none"}`}
    >
      <Show
        when={props.trigger}
        fallback={
          <Button
            variant={props.triggerVariant ?? "ghost"}
            slot="trigger"
            ariaLabel={props.ariaLabel ?? t("Document actions")}
            class={
              props.triggerClass ??
              "h-8 w-8 justify-center rounded-control! px-0 text-ink-subtle! hover:text-ink!"
            }
          >
            <Icon name="context-menu-more" />
          </Button>
        }
      >
        {props.trigger}
      </Show>

      <a-popover
        class="group popover-sheet"
        attr:placements={props.placements ?? "bottom-end"}
      >
        <div class="w-max p-2">
          {}
          <div
            class={`min-w-[100px] ${menuOrigin(props.placements)} surface-menu scale-95 rounded-panel p-1.5 opacity-0 transition-all duration-150 group-[&[enabled]]:scale-100 group-[&[enabled]]:opacity-100`}
          >
            <a-list
              on:change={handleSubmit}
              class="max-h-screen w-full min-w-[150px] space-y-0.5 overflow-auto text-ui outline-none"
            >
              {props.children}
            </a-list>
          </div>
        </div>
      </a-popover>
    </a-popover-trigger>
  );
}
