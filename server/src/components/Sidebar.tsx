import { createSignal, onCleanup, onMount } from "solid-js";
import { isServer } from "solid-js/web";
import { MOBILE_QUERY, useIsMobile } from "#composeables/useIsMobile.ts";
import { useDrawerReveal, useSwipeDrawer } from "#composeables/useSwipeDrawer.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Actions } from "#utils/actions.ts";
import { readStored, storedText, writeStored } from "#utils/clientStorage.ts";
import { cn } from "#utils/cn.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  parseSidebarWidth,
  SIDEBAR_WIDTH_KEY,
  writeSidebarWidthCookie,
} from "#utils/sidebarState.ts";
import { Navigation } from "./Navigation.tsx";

interface Props {
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  initialWidth?: number;
  /** Render the sidebar as a floating card over full-bleed content (e.g. canvas). */
  floating?: boolean;
}

const RESIZE_DRAG_THRESHOLD = 4;
const SNAP_THRESHOLD = 15;
const COMPACT_SWITCH_WIDTH = 150;
const LAYOUT_FADE_MS = 75;
/** Too narrow for the page to share with the whole sidebar. */
const NARROW_QUERY = "(width < 48rem) and (not (pointer: coarse))";

export function Sidebar(props: Props) {
  const t = useTranslation();
  const isMobile = useIsMobile();

  const defaultWidth = () => props.defaultWidth ?? DEFAULT_SIDEBAR_WIDTH;
  const minWidth = () => props.minWidth ?? MIN_SIDEBAR_WIDTH;
  const maxWidth = () => props.maxWidth ?? MAX_SIDEBAR_WIDTH;

  let sidebarRef: HTMLDivElement | undefined;
  const initialSidebarWidth = parseSidebarWidth(props.initialWidth, defaultWidth());

  const [currentWidth, setCurrentWidth] = createSignal(initialSidebarWidth);
  const [displayWidth, setDisplayWidth] = createSignal(initialSidebarWidth);
  const [isResizing, setIsResizing] = createSignal(false);
  const [isMobileOpen, setIsMobileOpen] = createSignal(false);
  const [compactLayout, setCompactLayout] = createSignal(
    initialSidebarWidth <= COMPACT_SWITCH_WIDTH,
  );
  const [contentOpacity, setContentOpacity] = createSignal(1);

  let layoutTimer: number | undefined;
  let pendingCompact: boolean | null = null;
  let hasDragged = false;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartWidth = 0;

  const isMobileViewport = () => window.matchMedia(MOBILE_QUERY).matches;
  const shouldUseCompactLayout = (width: number) => width <= COMPACT_SWITCH_WIDTH;

  function syncCompactLayout(width: number, animate = true) {
    const current = compactLayout();
    const next = shouldUseCompactLayout(width);
    if (next === current) {
      if (pendingCompact !== null) {
        pendingCompact = null;
        if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
        layoutTimer = undefined;
        setContentOpacity(1);
      }
      return;
    }
    if (!animate || isServer || typeof window === "undefined") {
      pendingCompact = null;
      if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
      layoutTimer = undefined;
      setCompactLayout(next);
      setContentOpacity(1);
      return;
    }
    if (pendingCompact === next) return;
    pendingCompact = next;
    if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
    setContentOpacity(0);
    layoutTimer = window.setTimeout(() => {
      const target = pendingCompact;
      pendingCompact = null;
      layoutTimer = undefined;
      if (target === null) return;
      if (shouldUseCompactLayout(displayWidth()) !== target) {
        setContentOpacity(1);
        return;
      }
      setCompactLayout(target);
      setContentOpacity(1);
    }, LAYOUT_FADE_MS + 5);
  }

  // The mobile drawer is always full width, whatever rail state the desktop width saved.
  const isCompact = () => compactLayout() && !isMobile();
  const expandedOpacity = () => (isCompact() ? 0 : 1);
  const labelOpacity = () => (isCompact() ? 0 : 1);
  const labelSpace = () => (isCompact() ? 0 : 1);

  const rowWidth = () => (isCompact() ? 36 : Math.max(0, displayWidth() - 34));
  const iconSize = () => (isCompact() ? 20 : 16);
  const botAvatarSize = () => (isCompact() ? 28 : 16.2);
  const botRowPad = () => (isCompact() ? 4 : 8);
  const botEmojiSize = () => (isCompact() ? 16 : 12);
  const toggleIconSize = () => (isCompact() ? 18 : 16);
  const spaceSelectorPad = () =>
    isCompact() ? Math.max(0, (displayWidth() - 62) / 2) : 4;

  const drawer = useSwipeDrawer({
    side: "left",
    size: () => {
      if (!sidebarRef) throw new Error("The sidebar is not mounted");
      return sidebarRef.offsetWidth;
    },
    openFromScreen: true,
    isOpen: isMobileOpen,
    setOpen: setIsMobileOpen,
  });

  const reveal = useDrawerReveal();

  function closeMobileDrawerOnDesktop() {
    if (!isMobileViewport() && isMobileOpen()) setIsMobileOpen(false);
  }

  /** The drawer covers the page, so following any link, also one in the dock's sheet, closes it. */
  function closeMobileDrawerOnLink(e: MouseEvent) {
    if (e.target instanceof Element && e.target.closest("a")) setIsMobileOpen(false);
  }

  function dispatchSidebarResize() {
    window.dispatchEvent(
      new CustomEvent("sidebar:resize", { detail: { width: currentWidth() } }),
    );
    // Only there in the desktop app, whose tabs begin where the sidebar ends.
    const { dataset } = document.documentElement;
    if (dataset.titleBar !== undefined) dataset.titleBar = `${currentWidth()}`;
  }

  function persistSidebarWidth(width: number) {
    const parsedWidth = parseSidebarWidth(width, defaultWidth());
    // What is chosen in a narrow window is for that window only.
    if (!window.matchMedia(NARROW_QUERY).matches) {
      writeStored(SIDEBAR_WIDTH_KEY, parsedWidth.toString(), storedText);
    }
    writeSidebarWidthCookie(parsedWidth);
  }

  function applyWidth(width: number) {
    setCurrentWidth(width);
    setDisplayWidth(width);
    syncCompactLayout(width, false);
    persistSidebarWidth(width);
    dispatchSidebarResize();
  }

  function fitWindow() {
    const saved = readStored(SIDEBAR_WIDTH_KEY, storedText);
    applyWidth(
      window.matchMedia(NARROW_QUERY).matches
        ? minWidth()
        : parseSidebarWidth(saved, defaultWidth()),
    );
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
    syncCompactLayout(displayWidth());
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
    syncCompactLayout(clamped);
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
    document.addEventListener("click", closeMobileDrawerOnLink, { capture: true });

    Actions.register("ui:toggle:sidebar", {
      title: t("Toggle Sidebar"),
      description: t("Open or close the sidebar menu"),
      group: "navigation",
      run: async () => {
        applyWidth(currentWidth() === minWidth() ? defaultWidth() : minWidth());
        queueMicrotask(() => window.dispatchEvent(new Event("resize")));
      },
    });

    Actions.register("sidebar:toggle-mobile", {
      title: t("Toggle Mobile Sidebar"),
      description: t("Open or close the mobile sidebar menu"),
      group: "navigation",
      run: async () => {
        setIsMobileOpen(!isMobileOpen());
      },
    });

    const narrow = window.matchMedia(NARROW_QUERY);
    fitWindow();
    narrow.addEventListener("change", fitWindow);
    onCleanup(() => narrow.removeEventListener("change", fitWindow));
  });

  onCleanup(() => {
    if (isServer) return;

    if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
    window.removeEventListener("resize", closeMobileDrawerOnDesktop);
    document.removeEventListener("click", closeMobileDrawerOnLink, { capture: true });
    Actions.unregister("ui:toggle:sidebar");
    Actions.unregister("sidebar:toggle-mobile");
  });

  return (
    <>
      <button
        type="button"
        aria-label={t("Close")}
        inert={!isMobileOpen()}
        class="fixed inset-0 z-40 touch-pan-y transition-[backdrop-filter] md:hidden"
        style={{
          "backdrop-filter":
            reveal.progress() === 0 ? undefined : `blur(${reveal.progress() * 3}px)`,
          transition: reveal.isDragging() ? "none" : undefined,
        }}
        onClick={() => setIsMobileOpen(false)}
        onTouchStart={drawer.startFromDrawer}
      />
      <div
        ref={sidebarRef}
        data-mobile-open={isMobileOpen() ? "" : undefined}
        style={{
          "--sidebar-rendered-width": `${displayWidth()}px`,
          "--sidebar-row-width": `${rowWidth()}px`,
          "--sidebar-row-height": "36px",
          "--sidebar-bot-row-pad": `${botRowPad()}px`,
          "--sidebar-icon-size": `${iconSize()}px`,
          "--sidebar-bot-avatar-size": `${botAvatarSize()}px`,
          "--sidebar-bot-emoji-size": `${botEmojiSize()}px`,
          "--sidebar-toggle-icon-size": `${toggleIconSize()}px`,
          "--sidebar-expanded-opacity": `${expandedOpacity()}`,
          "--sidebar-label-opacity": `${labelOpacity()}`,
          "--sidebar-label-space": `${labelSpace()}`,
          "--sidebar-rail-opacity": `${1 - expandedOpacity()}`,
          "--sidebar-expanded-pointer-events": isCompact() ? "none" : "auto",
          "--sidebar-rail-pointer-events": isCompact() ? "auto" : "none",
          "--sidebar-expanded-visibility": isCompact() ? "hidden" : "visible",
          "--sidebar-rail-visibility": isCompact() ? "visible" : "hidden",
          "--sidebar-space-selector-pad": `${spaceSelectorPad()}px`,
          translate: drawer.translate(),
          transition: drawer.transition(),
        }}
        class={cn(
          "@container sidebar flex md:p-2",
          "fixed top-0 bottom-0 w-[calc(100%-3rem)] touch-pan-y transition-transform will-change-transform md:w-(--sidebar-rendered-width)",
          "z-40 md:z-10",
          "md:translate-x-0",
          isMobileOpen() || drawer.isDragging() ? "translate-x-0" : "-translate-x-full",
        )}
        onTouchStart={drawer.startFromDrawer}
      >
        <div
          class={cn(
            "sidebar-panel relative flex h-full w-full flex-col overflow-hidden transition-[background-color,border-color,box-shadow] *:relative *:z-10 max-md:bg-app max-md:pt-(--safe-area-top) md:rounded-panel md:border",
            props.floating
              ? "md:border-line md:bg-surface md:shadow-e2"
              : "md:border-transparent md:bg-transparent md:shadow-none",
          )}
        >
          <div
            class="flex h-full min-h-0 flex-col transition-opacity duration-75 ease-out"
            style={{ opacity: contentOpacity() }}
          >
            <Navigation
              collapsed={currentWidth() === minWidth()}
              onToggleCollapse={() => Actions.run("ui:toggle:sidebar")}
            />
          </div>
        </div>

        {/* The resize affordance lives in the gutter between the panel and the
            content card, never on top of either surface. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a drag handle, not a control. */}
        <div
          class="sidebar-resize-handle group absolute inset-y-2 right-0 z-20 hidden w-2 cursor-col-resize md:block"
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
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
