import { createEffect, createMemo } from "solid-js";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { useMediaQuery } from "#composeables/useIsDesktop.ts";
import { setDockInsets } from "#utils/insets.ts";

const RIGHT_DOCK_MARGIN = 8;

export function DockedWindowLayout() {
  const { leftWindows, rightWindows } = useDockedWindows();
  // In a narrower window the panels lie over the page, which has no room to give.
  const hasRoom = useMediaQuery("(width >= 48rem)");

  const leftDock = createMemo(() =>
    hasRoom()
      ? leftWindows().reduce((sum, w) => sum + w.width, 0) +
        (leftWindows().length > 0 ? RIGHT_DOCK_MARGIN : 0)
      : 0,
  );
  const rightDock = createMemo(() =>
    hasRoom() && rightWindows().length > 0
      ? rightWindows().reduce((sum, w) => sum + w.width, 0) + RIGHT_DOCK_MARGIN
      : 0,
  );

  createEffect(() => setDockInsets(leftDock(), rightDock()));

  return <div class="hidden" aria-hidden="true" />;
}
