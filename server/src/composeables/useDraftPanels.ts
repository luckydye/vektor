import { useDockedWindows } from "./useDockedWindows.ts";

export const DRAFT_PANEL_DEFAULTS = { side: "left", width: 560 } as const;

export function draftPanelId(extensionId: string): string {
  return `app-draft:${extensionId}`;
}

/** Every draft has a docked panel of its own, which stays open while moving through the space. */
export function useDraftPanels() {
  const { open, toggle, windows } = useDockedWindows();
  return {
    isOpen: (extensionId: string) =>
      windows().get(draftPanelId(extensionId))?.open ?? false,
    open: (extensionId: string) => open(draftPanelId(extensionId), DRAFT_PANEL_DEFAULTS),
    toggle: (extensionId: string) =>
      toggle(draftPanelId(extensionId), DRAFT_PANEL_DEFAULTS),
  };
}
