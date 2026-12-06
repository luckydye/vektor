import { createEffect, onCleanup, onMount } from "solid-js";
import { useSwipeDrawer } from "./useSwipeDrawer.ts";

const PANEL_SELECTOR =
  ".popover-sheet[enabled] > * > *, .dialog-layer[enabled] .dialog-panel";

export function usePopoverSheets() {
  let panel: HTMLElement | null = null;

  function currentPanel() {
    if (!panel) throw new Error("No popover sheet is being swiped");
    return panel;
  }

  const drawer = useSwipeDrawer({
    side: "bottom",
    size: () => currentPanel().offsetHeight,
    isOpen: () => panel !== null,
    setOpen: (open) => {
      if (open) return;
      currentPanel().dispatchEvent(new CustomEvent("exit", { bubbles: true }));
    },
  });

  createEffect(() => {
    const translate = drawer.translate();
    const transition = drawer.transition();
    if (!panel) return;
    panel.style.translate = translate ?? "";
    panel.style.transition = transition ?? "";
  });

  function findPanel(e: TouchEvent) {
    const target = e.target;
    panel =
      target instanceof Element ? target.closest<HTMLElement>(PANEL_SELECTOR) : null;
    if (panel) drawer.startFromDrawer(e);
  }

  onMount(() => {
    document.addEventListener("touchstart", findPanel, { capture: true });
    onCleanup(() => document.removeEventListener("touchstart", findPanel, true));
  });
}
