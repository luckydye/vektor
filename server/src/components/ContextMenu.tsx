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
  /** Styles the built-in trigger without introducing a second SSR branch. */
  triggerVariant?: "secondary" | "outline";
  triggerClass?: string;
  /**
   * Replaces the default trigger button, which must carry `slot="trigger"`.
   * For a menu sitting on artwork, where the button's own styling would fight
   * the surface behind it.
   */
  trigger?: JSX.Element;
  /** Classes for the wrapping trigger element; defaults to `flex-none`. */
  class?: string;
  /** The menu's trigger element, to open and close it from code. */
  ref?: (trigger: ContextMenuHandle) => void;
}

/** What `ref` hands over: the popover trigger's own methods. */
export type ContextMenuHandle = HTMLElement & { show(): void; hide(): void };

// A plain element, not an <a-list-item>: a-list only collects list items, so
// keyboard navigation skips the separator.
export function ContextMenuSeparator() {
  return <div class="my-5xs border-neutral-100 border-t dark:border-white/10" />;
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
            variant={props.triggerVariant ?? "secondary"}
            slot="trigger"
            ariaLabel={props.ariaLabel ?? t("Document actions")}
            class={props.triggerClass ?? "px-4xs"}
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
          {/* Fade the panel itself, not a wrapper: an ancestor with opacity < 1
              becomes the backdrop root, so the panel's backdrop-filter would
              blur nothing until the fade ends. */}
          <div
            class={`min-w-[100px] ${menuOrigin(props.placements)} surface-menu scale-95 rounded-xl p-5xs opacity-0 transition-all duration-150 group-[&[enabled]]:scale-100 group-[&[enabled]]:opacity-100`}
          >
            <a-list
              on:change={handleSubmit}
              class="max-h-screen w-full min-w-[150px] space-y-5xs overflow-auto text-interactive outline-none"
            >
              {props.children}
            </a-list>
          </div>
        </div>
      </a-popover>
    </a-popover-trigger>
  );
}
