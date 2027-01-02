import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import {
  resolveDockedWidths,
  useDockedWindows,
} from "#composeables/useDockedWindows.ts";
import { useMediaQuery } from "#composeables/useIsDesktop.ts";
import { useVisualViewport } from "#composeables/useVisualViewport.ts";
import { getInsets, onInsets, setDockInsets } from "#utils/insets.ts";

const RIGHT_DOCK_MARGIN = 8;

export function DockedWindowLayout() {
  const { leftWindows, rightWindows } = useDockedWindows();
  // In a narrower window the panels lie over the page, which has no room to give.
  const hasRoom = useMediaQuery("(width >= 48rem)");
  const viewport = useVisualViewport();
  const [sidebarWidth, setSidebarWidth] = createSignal(getInsets().sidebar);

  onMount(() => {
    const stop = onInsets((insets) => setSidebarWidth(insets.sidebar));
    onCleanup(() => stop());
  });

  const resolvedWidths = createMemo(() =>
    resolveDockedWidths(
      leftWindows(),
      rightWindows(),
      viewport().width,
      sidebarWidth(),
    ),
  );

  const visibleLeft = createMemo(() =>
    leftWindows().filter((w) => resolvedWidths().has(w.id)),
  );
  const visibleRight = createMemo(() =>
    rightWindows().filter((w) => resolvedWidths().has(w.id)),
  );

  const leftDock = createMemo(() =>
    hasRoom() && visibleLeft().length > 0
      ? visibleLeft().reduce(
          (sum, w) => sum + (resolvedWidths().get(w.id) ?? 0) + RIGHT_DOCK_MARGIN,
          0,
        )
      : 0,
  );
  const rightDock = createMemo(() =>
    hasRoom() && visibleRight().length > 0
      ? visibleRight().reduce(
          (sum, w) => sum + (resolvedWidths().get(w.id) ?? 0) + RIGHT_DOCK_MARGIN,
          0,
        )
      : 0,
  );

  let previousLayoutKey: string | undefined;

  createEffect(() => {
    const layoutKey = `${visibleLeft()
      .map((w) => w.id)
      .join(",")}|${visibleRight()
      .map((w) => w.id)
      .join(",")}`;
    const animate =
      previousLayoutKey !== undefined && layoutKey !== previousLayoutKey;
    previousLayoutKey = layoutKey;
    setDockInsets(leftDock(), rightDock(), animate);
  });

  return <div class="hidden" aria-hidden="true" />;
}
