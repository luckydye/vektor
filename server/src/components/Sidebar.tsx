import { createSignal, onCleanup, onMount } from "solid-js";
import { isServer } from "solid-js/web";
import { cn } from "#utils/cn.ts";
import { MOBILE_QUERY } from "#composeables/useIsMobile.ts";
import { Actions } from "#utils/actions.ts";
import { readStored, storedText, writeStored } from "#utils/clientStorage.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  parseSidebarWidth,
  SIDEBAR_WIDTH_KEY,
  writeSidebarWidthCookie,
} from "#utils/sidebarState.ts";
import { Navigation } from "./Navigation.tsx";
import { useSwipeDrawer } from "#composeables/useSwipeDrawer.ts";
import { useTranslation } from "#composeables/useTranslation.ts";

interface Props {
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  initialWidth?: number;
}

const RESIZE_DRAG_THRESHOLD = 4;
const SNAP_THRESHOLD = 15;

export function Sidebar(props: Props) {
  const t = useTranslation();

  const defaultWidth = () => props.defaultWidth ?? DEFAULT_SIDEBAR_WIDTH;
  const minWidth = () => props.minWidth ?? MIN_SIDEBAR_WIDTH;
  const maxWidth = () => props.maxWidth ?? MAX_SIDEBAR_WIDTH;

  let sidebarRef: HTMLDivElement | undefined;
  const initialSidebarWidth = parseSidebarWidth(props.initialWidth, defaultWidth());

  const [currentWidth, setCurrentWidth] = createSignal(initialSidebarWidth);
  const [displayWidth, setDisplayWidth] = createSignal(initialSidebarWidth);
  const [isResizing, setIsResizing] = createSignal(false);
  const [isMobileOpen, setIsMobileOpen] = createSignal(false);

  let hasDragged = false;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartWidth = 0;

  const isMobileViewport = () => window.matchMedia(MOBILE_QUERY).matches;

  const railProgress = () => {
    const low = minWidth();
    const morphHigh = Math.min(defaultWidth(), low + 96);
    if (morphHigh <= low) return 1;
    const width = Math.max(low, Math.min(morphHigh, displayWidth()));
    return (width - low) / (morphHigh - low);
  };

  const expandedOpacity = () => railProgress();

  const rowWidth = () => Math.max(0, displayWidth() - 34);

  const iconSize = () => 20 + (16 - 20) * railProgress();
  const botAvatarSize = () => 28 + (16.2 - 28) * railProgress();

  const collapsedRowWidth = () => Math.max(0, minWidth() - 34);
  const rowPad = () => {
    const collapsedPad = Math.max(0, (collapsedRowWidth() - 20) / 2);
    return 8 + (1 - railProgress()) * Math.max(0, collapsedPad - 8);
  };
  const botRowPad = () => {
    const collapsedPad = Math.max(0, (collapsedRowWidth() - 28) / 2);
    return 8 + (1 - railProgress()) * Math.max(0, collapsedPad - 8);
  };

  const drawer = useSwipeDrawer({
    side: "left",
    size: () => window.innerWidth,
    openFromScreen: true,
    isOpen: isMobileOpen,
    setOpen: setIsMobileOpen,
  });

  function closeMobileDrawerOnDesktop() {
    if (!isMobileViewport() && isMobileOpen()) setIsMobileOpen(false);
  }

  function dispatchSidebarResize() {
    window.dispatchEvent(
      new CustomEvent("sidebar:resize", { detail: { width: currentWidth() } }),
    );
  }

  function persistSidebarWidth(width: number) {
    const parsedWidth = parseSidebarWidth(width, defaultWidth());
    writeStored(SIDEBAR_WIDTH_KEY, parsedWidth.toString(), storedText);
    writeSidebarWidthCookie(parsedWidth);
  }

  function handleResize(e: MouseEvent) {
    if (!isResizing() || !sidebarRef) return;

    const deltaX = e.clientX - resizeStartX;
    const deltaY = e.clientY - resizeStartY;
    if (!hasDragged) {
      if (Math.hypot(deltaX, deltaY) < RESIZE_DRAG_THRESHOLD) return;
      hasDragged = true;
    }

    let newWidth = resizeStartWidth + deltaX;
    if (Math.abs(newWidth - defaultWidth()) <= SNAP_THRESHOLD) newWidth = defaultWidth();
    else if (Math.abs(newWidth - minWidth()) <= SNAP_THRESHOLD) newWidth = minWidth();

    if (newWidth < minWidth()) {
      setDisplayWidth(minWidth() - (minWidth() - newWidth) * 0.2);
    } else if (newWidth > maxWidth()) {
      setDisplayWidth(maxWidth() + (newWidth - maxWidth()) * 0.2);
    } else {
      setDisplayWidth(newWidth);
    }

    setCurrentWidth(Math.max(minWidth(), Math.min(maxWidth(), displayWidth())));
    dispatchSidebarResize();
  }

  function stopResize() {
    const didDrag = hasDragged;
    setIsResizing(false);
    document.removeEventListener("mousemove", handleResize);
    document.removeEventListener("mouseup", stopResize);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";

    if (!didDrag) {
      Actions.run("ui:toggle:sidebar");
      return;
    }

    const clamped = Math.max(minWidth(), Math.min(maxWidth(), displayWidth()));
    setCurrentWidth(clamped);
    setDisplayWidth(clamped);
    persistSidebarWidth(clamped);
    dispatchSidebarResize();
  }

  function startResize(e: MouseEvent) {
    setIsResizing(true);
    hasDragged = false;
    resizeStartX = e.clientX;
    resizeStartY = e.clientY;
    resizeStartWidth = currentWidth();
    e.preventDefault();
    e.stopPropagation();

    document.addEventListener("mousemove", handleResize);
    document.addEventListener("mouseup", stopResize);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  onMount(() => {
    window.addEventListener("resize", closeMobileDrawerOnDesktop);

    Actions.register("ui:toggle:sidebar", {
      title: t("Toggle Sidebar"),
      description: t("Open or close the sidebar menu"),
      group: "navigation",
      run: async () => {
        const targetWidth = currentWidth() === minWidth() ? defaultWidth() : minWidth();
        setCurrentWidth(targetWidth);
        setDisplayWidth(targetWidth);
        persistSidebarWidth(targetWidth);
        dispatchSidebarResize();
        queueMicrotask(() => window.dispatchEvent(new Event("resize")));
      },
    });

    Actions.register("sidebar:toggle-mobile", {
      title: t("Toggle Mobile Sidebar"),
      description: t("Open or close the mobile sidebar menu"),
      group: "navigation",
      run: async () => setIsMobileOpen(!isMobileOpen()),
    });

    const savedWidth = readStored(SIDEBAR_WIDTH_KEY, storedText);
    const resolved = savedWidth
      ? parseSidebarWidth(savedWidth, initialSidebarWidth)
      : initialSidebarWidth;
    setCurrentWidth(resolved);
    setDisplayWidth(resolved);
    persistSidebarWidth(resolved);

    dispatchSidebarResize();
  });

  onCleanup(() => {
    if (isServer) return;

    window.removeEventListener("resize", closeMobileDrawerOnDesktop);
    Actions.unregister("ui:toggle:sidebar");
    Actions.unregister("sidebar:toggle-mobile");
  });

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: closes the drawer when a link inside it is followed. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the links themselves are the keyboard path. */}
      <div
        ref={sidebarRef}
        style={{
          "--sidebar-rendered-width": `${displayWidth()}px`,
          "--sidebar-row-width": `${rowWidth()}px`,
          "--sidebar-row-height": "36px",
          "--sidebar-row-pad": `${rowPad()}px`,
          "--sidebar-bot-row-pad": `${botRowPad()}px`,
          "--sidebar-icon-size": `${iconSize()}px`,
          "--sidebar-bot-avatar-size": `${botAvatarSize()}px`,
          "--sidebar-bot-emoji-size": `${16 + (12 - 16) * railProgress()}px`,
          "--sidebar-toggle-icon-size": `${18 + (16 - 18) * railProgress()}px`,
          "--sidebar-expanded-opacity": `${expandedOpacity()}`,
          "--sidebar-rail-opacity": `${1 - expandedOpacity()}`,
          "--sidebar-expanded-pointer-events":
            expandedOpacity() > 0.5 ? "auto" : "none",
          "--sidebar-rail-pointer-events": expandedOpacity() < 0.5 ? "auto" : "none",
          "--sidebar-expanded-visibility":
            expandedOpacity() > 0.01 ? "visible" : "hidden",
          "--sidebar-rail-visibility": expandedOpacity() < 0.99 ? "visible" : "hidden",
          translate: drawer.translate(),
          transition: drawer.transition(),
        }}
        class={cn(
          "@container sidebar flex md:p-2",
          "fixed top-0 bottom-0 w-full touch-pan-y transition-transform will-change-transform md:w-(--sidebar-rendered-width)",
          "z-40 md:z-10",
          "md:translate-x-0",
          isMobileOpen() || drawer.isDragging() ? "translate-x-0" : "-translate-x-full",
        )}
        onClick={(e) => {
          const target = e.target as HTMLElement;
          if (target.tagName === "A" || target.closest("a")) setIsMobileOpen(false);
        }}
        onTouchStart={drawer.startFromDrawer}
      >
        <div
          class={cn(
            "sidebar-panel relative flex h-full w-full flex-col max-md:pt-[env(safe-area-inset-top)] overflow-hidden bg-surface *:relative *:z-10 transition-shadow border-line md:rounded-panel md:border md:shadow-e2",
          )}
        >
          <Navigation
            collapsed={currentWidth() === minWidth()}
            onToggleCollapse={() => Actions.run("ui:toggle:sidebar")}
          />
        </div>

        {/* The resize affordance lives in the gutter between the panel and the
            content card, never on top of either surface. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a drag handle, not a control. */}
        <div
          class="sidebar-resize-handle group absolute inset-y-2 right-0 z-20 hidden w-2 cursor-col-resize md:block"
          onMouseDown={startResize}
        >
          <span
            aria-hidden="true"
            class={cn(
              "pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-line-emphasis opacity-0 transition-[opacity,background-color] group-hover:bg-accent group-hover:opacity-100",
              isResizing() && "bg-accent opacity-100",
            )}
          />
        </div>
      </div>
    </>
  );
}
