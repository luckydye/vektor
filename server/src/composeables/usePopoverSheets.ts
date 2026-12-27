import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { useSwipeDrawer } from "./useSwipeDrawer.ts";

const PANEL_SELECTOR =
  ".popover-sheet[enabled] > * > *, .dialog-layer[enabled] .dialog-panel:not(.dialog-panel-centered)";

export function usePopoverSheets() {
  let panel: HTMLElement | null = null;

  function currentPanel() {
    if (!panel) throw new Error("No popover sheet is being swiped");
    return panel;
  }

  // The drawer's move listener blocks page scrolling, so it only listens while a sheet is open.
  const [sheetOpen, setSheetOpen] = createSignal(false);

  const drawer = useSwipeDrawer({
    side: "bottom",
    active: sheetOpen,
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
    // Popover sheets and dialogs show by toggling `enabled`.
    const update = () => setSheetOpen(document.querySelector(PANEL_SELECTOR) !== null);
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["enabled"],
    });
    update();
    onCleanup(() => {
      document.removeEventListener("touchstart", findPanel, true);
      observer.disconnect();
    });
  });
}
