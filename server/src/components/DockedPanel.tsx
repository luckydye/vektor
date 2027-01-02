import {
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  type DockedWindowState,
  MIN_CONTENT_PANE_WIDTH,
  MIN_DOCKED_PANEL_WIDTH,
  resolveDockedWidths,
  useDockedWindows,
} from "#composeables/useDockedWindows.ts";
import { useIsDesktop, useMediaQuery } from "#composeables/useIsDesktop.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import {
  useVisualViewport,
  viewportLayerStyle,
} from "#composeables/useVisualViewport.ts";
import { getInsets, type Insets, onInsets, titleBarHeight } from "#utils/insets.ts";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { SwipeDrawer } from "./SwipeDrawer.tsx";

interface Props {
  id: string;
  title: string;
  defaultSide?: "left" | "right";
  defaultWidth?: number;
  defaultMode?: "docked" | "floating";
  swipeToOpen?: boolean;
  headerStart?: JSX.Element;
  actions?: JSX.Element;
  onClose?: () => void;
  children?: JSX.Element;
}

const DOCK_THRESHOLD = 100;
const DOCK_MARGIN = 8;
const MIN_WIDTH = MIN_DOCKED_PANEL_WIDTH;
const MIN_HEIGHT = 200;
const PANEL_ANIMATION_MS = 220;

export function DockedPanel(props: Props) {
  const t = useTranslation();

  const {
    register,
    deregister,
    open,
    close,
    dock,
    undock,
    setWidth,
    setPosition,
    windows,
    leftWindows,
    rightWindows,
  } = useDockedWindows();

  const state = createMemo<DockedWindowState | undefined>(() => windows().get(props.id));
  const isOpen = createMemo(() => state()?.open ?? false);
  const mode = createMemo(() => state()?.mode ?? "docked");
  const side = createMemo(() => state()?.side ?? props.defaultSide ?? "right");
  const rawWidth = createMemo(() =>
    Math.max(MIN_WIDTH, state()?.width ?? props.defaultWidth ?? 380),
  );

  const [floatX, setFloatX] = createSignal(100);
  const [floatY, setFloatY] = createSignal(100);
  const [floatW, setFloatW] = createSignal(
    Math.max(MIN_WIDTH, props.defaultWidth ?? 380),
  );
  const [floatH, setFloatH] = createSignal(600);

  const [insets, setInsets] = createSignal<Insets>(getInsets());
  const [rendered, setRendered] = createSignal(false);
  const [entered, setEntered] = createSignal(false);
  let closeTimer: number | undefined;
  let enterFrame: number | undefined;
  let pendingCloseCallback = false;
  let lastPrecedingWidth = 0;
  let lastDockedWidth = Math.max(MIN_WIDTH, props.defaultWidth ?? 380);

  const isDesktop = useIsDesktop();
  const hasRoom = useMediaQuery("(width >= 48rem)");
  const viewport = useVisualViewport();

  function sidebarOffset(): number {
    return isDesktop() ? insets().sidebar : 0;
  }

  const resolvedDockedWidths = createMemo(() =>
    resolveDockedWidths(
      leftWindows(),
      rightWindows(),
      viewport().width,
      sidebarOffset(),
    ),
  );

  const isVisibleOnDesktop = createMemo(
    () =>
      isOpen() &&
      (mode() !== "docked" ||
        (hasRoom() && resolvedDockedWidths().has(props.id))),
  );

  const width = createMemo(() => {
    if (mode() !== "docked") return rawWidth();
    if (!isVisibleOnDesktop()) return lastDockedWidth;
    const resolved = resolvedDockedWidths().get(props.id) ?? rawWidth();
    lastDockedWidth = resolved;
    return resolved;
  });

  const topEdge = () => Math.max(DOCK_MARGIN, titleBarHeight());

  function precedingWidth(): number {
    if (!isVisibleOnDesktop()) return lastPrecedingWidth;
    const resolved = resolvedDockedWidths();
    const list = (side() === "left" ? leftWindows() : rightWindows()).filter((w) =>
      resolved.has(w.id),
    );
    const idx = list.findIndex((w) => w.id === props.id);
    const total = list
      .slice(0, Math.max(0, idx))
      .reduce((sum, w) => sum + (resolved.get(w.id) ?? w.width) + DOCK_MARGIN, 0);
    lastPrecedingWidth = total;
    return total;
  }

  createEffect(
    on(isVisibleOnDesktop, (openNow) => {
      if (closeTimer !== undefined) {
        window.clearTimeout(closeTimer);
        closeTimer = undefined;
      }
      if (enterFrame !== undefined) {
        cancelAnimationFrame(enterFrame);
        enterFrame = undefined;
      }

      if (openNow) {
        pendingCloseCallback = false;
        setRendered(true);
        enterFrame = requestAnimationFrame(() => {
          enterFrame = requestAnimationFrame(() => {
            enterFrame = undefined;
            setEntered(true);
          });
        });
        return;
      }

      if (!rendered()) return;
      setEntered(false);

      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const delay = !isDesktop() || reducedMotion ? 0 : PANEL_ANIMATION_MS;

      if (delay === 0) {
        setRendered(false);
        if (pendingCloseCallback) {
          pendingCloseCallback = false;
          props.onClose?.();
        }
        return;
      }

      closeTimer = window.setTimeout(() => {
        closeTimer = undefined;
        setRendered(false);
        if (pendingCloseCallback) {
          pendingCloseCallback = false;
          props.onClose?.();
        }
      }, delay);
    }),
  );

  function dockedLeft(): number {
    if (side() === "left") return sidebarOffset() + precedingWidth();
    return viewport().width - DOCK_MARGIN - precedingWidth() - width();
  }

  const overlayStyle = createMemo<JSX.CSSProperties>(() => {
    if (mode() === "docked") {
      const base = {
        top: `calc(${viewport().offsetTop}px + var(--content-top))`,
        width: `min(${width()}px, 100vw - ${DOCK_MARGIN * 2}px)`,
        height: `calc(${viewport().height - DOCK_MARGIN}px - var(--content-top))`,
      };
      return side() === "left"
        ? { ...base, left: `${sidebarOffset() + precedingWidth()}px` }
        : { ...base, right: `${DOCK_MARGIN + precedingWidth()}px` };
    }
    return {
      left: `${viewport().offsetLeft + floatX()}px`,
      top: `${viewport().offsetTop + floatY()}px`,
      width: `${floatW()}px`,
      height: `${floatH()}px`,
    };
  });

  createEffect(
    on(state, (s) => {
      if (!s || s.mode !== "floating") return;
      if (s.x != null) setFloatX(s.x);
      if (s.y != null) setFloatY(s.y);
      if (s.height != null) setFloatH(s.height);
      setFloatW(s.width);
    }),
  );

  /** Keeps the moves coming while the pointer is over an iframe, which would swallow them. */
  function capturePointer(e: PointerEvent & { currentTarget: HTMLElement }) {
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let windowStartX = 0;
  let windowStartY = 0;

  function onDragStart(e: MouseEvent) {
    if ((e.target as HTMLElement).closest(".panel-close")) return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;

    if (mode() === "docked") {
      windowStartX = dockedLeft();
      windowStartY = topEdge();
      setFloatX(windowStartX);
      setFloatY(windowStartY);
      setFloatW(width());
      setFloatH(viewport().height - topEdge() - DOCK_MARGIN);
    } else {
      windowStartX = floatX();
      windowStartY = floatY();
    }
    e.preventDefault();
  }

  let resizing = false;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartW = 0;
  let resizeStartH = 0;
  let resizeEdge: "inner" | "corner" = "corner";
  let resizeStartOthers: { id: string; width: number }[] = [];

  function onResizeEdgeStart(e: MouseEvent) {
    resizing = true;
    resizeEdge = "inner";
    resizeStartX = e.clientX;
    resizeStartY = e.clientY;
    resizeStartW = width();
    resizeStartH = floatH();
    const resolved = resolvedDockedWidths();
    const sameSide = (side() === "left" ? leftWindows() : rightWindows()).filter(
      (w) => w.id !== props.id && resolved.has(w.id),
    );
    const otherSide = (side() === "left" ? rightWindows() : leftWindows()).filter(
      (w) => w.id !== props.id && resolved.has(w.id),
    );
    resizeStartOthers = [...sameSide, ...otherSide].map((w) => ({
      id: w.id,
      width: resolved.get(w.id) ?? w.width,
    }));
    e.preventDefault();
    e.stopPropagation();
  }

  function onResizeCornerStart(e: MouseEvent) {
    resizing = true;
    resizeEdge = "corner";
    resizeStartX = e.clientX;
    resizeStartY = e.clientY;
    resizeStartW = mode() === "floating" ? floatW() : width();
    resizeStartH = floatH();
    e.preventDefault();
    e.stopPropagation();
  }

  function onMouseMove(e: MouseEvent) {
    if (dragging) {
      const newX = Math.max(0, windowStartX + (e.clientX - dragStartX));
      const newY = Math.max(titleBarHeight(), windowStartY + (e.clientY - dragStartY));

      if (mode() === "docked") {
        const threshold =
          side() === "left"
            ? sidebarOffset() + precedingWidth() + DOCK_THRESHOLD
            : viewport().width - DOCK_MARGIN - width() - DOCK_THRESHOLD;
        const movedAway = side() === "left" ? newX > threshold : newX < threshold;

        if (movedAway) {
          undock(props.id);
          setFloatX(newX);
          setFloatY(newY);
        }
      } else {
        setFloatX(newX);
        setFloatY(newY);
      }
    } else if (resizing) {
      if (mode() === "docked") {
        const dx = e.clientX - resizeStartX;
        const dir = side() === "right" ? -1 : 1;
        const count = resizeStartOthers.length + 1;
        const gutters = (count + 1) * DOCK_MARGIN;
        const budget = Math.max(
          MIN_WIDTH,
          viewport().width - sidebarOffset() - MIN_CONTENT_PANE_WIDTH - gutters,
        );
        const minOthers = resizeStartOthers.length * MIN_WIDTH;
        const maxWidth = Math.max(MIN_WIDTH, budget - minOthers);
        const newW = Math.max(MIN_WIDTH, Math.min(maxWidth, resizeStartW + dx * dir));
        setWidth(props.id, newW);

        // Keep other docked panels at their starting width unless we need to borrow
        // space from them to stay within the viewport budget.
        let remainingBudget = Math.max(minOthers, budget - newW);
        const totalStartOthers = resizeStartOthers.reduce(
          (sum, w) => sum + w.width,
          0,
        );
        let overflow = Math.max(0, totalStartOthers - remainingBudget);

        for (const other of resizeStartOthers) {
          const reducible = Math.max(0, other.width - MIN_WIDTH);
          const take = Math.min(reducible, overflow);
          overflow -= take;
          remainingBudget -= other.width - take;
          setWidth(other.id, other.width - take);
        }
      } else {
        setFloatW(Math.max(MIN_WIDTH, resizeStartW + (e.clientX - resizeStartX)));
        if (resizeEdge === "corner") {
          setFloatH(Math.max(MIN_HEIGHT, resizeStartH + (e.clientY - resizeStartY)));
        }
      }
    }
  }

  function onMouseUp() {
    if (dragging) {
      if (mode() === "floating") {
        const sidebar = sidebarOffset();
        const nearLeft = floatX() < sidebar + DOCK_THRESHOLD;
        const nearRight = floatX() + floatW() > viewport().width - DOCK_THRESHOLD;

        if (nearLeft) {
          dock(props.id, "left");
        } else if (nearRight) {
          dock(props.id, "right");
        } else {
          setPosition(props.id, floatX(), floatY(), floatW(), floatH());
        }
      }
      dragging = false;
    } else if (resizing) {
      if (mode() === "floating") {
        setPosition(props.id, floatX(), floatY(), floatW(), floatH());
      }
      resizing = false;
    }
  }

  function clampFloating() {
    if (mode() !== "floating") return;
    const maxX = viewport().width - floatW() - DOCK_MARGIN;
    if (floatX() > maxX) setFloatX(Math.max(0, maxX));
    setFloatH(
      Math.min(
        floatH(),
        Math.max(MIN_HEIGHT, viewport().height - topEdge() - DOCK_MARGIN),
      ),
    );
    const maxY = viewport().height - floatH() - DOCK_MARGIN;
    if (floatY() > maxY) setFloatY(Math.max(titleBarHeight(), maxY));
  }

  createEffect(on(viewport, clampFloating, { defer: true }));

  function onClose() {
    if (!isDesktop()) {
      close(props.id);
      props.onClose?.();
      return;
    }
    pendingCloseCallback = true;
    close(props.id);
  }

  onMount(() => {
    register(props.id, {
      mode: props.defaultMode ?? "docked",
      side: props.defaultSide ?? "right",
      width: props.defaultWidth ?? 380,
    });

    const stopInsets = onInsets(setInsets);

    window.addEventListener("pointermove", onMouseMove);
    window.addEventListener("pointerup", onMouseUp);
    window.addEventListener("pointercancel", onMouseUp);

    onCleanup(() => {
      if (closeTimer !== undefined) window.clearTimeout(closeTimer);
      if (enterFrame !== undefined) cancelAnimationFrame(enterFrame);
      deregister(props.id);
      window.removeEventListener("pointermove", onMouseMove);
      window.removeEventListener("pointerup", onMouseUp);
      window.removeEventListener("pointercancel", onMouseUp);
      stopInsets?.();
    });
  });

  return (
    <Show
      when={isDesktop()}
      fallback={
        <Show
          when={props.swipeToOpen}
          fallback={
            <Dialog
              show={isOpen()}
              title={props.title}
              header={
                props.actions && (
                  <div class="flex flex-1 items-center gap-2">
                    <h2 class="flex-1 font-semibold text-neutral-900 text-size-medium">
                      {props.title}
                    </h2>
                    {props.actions}
                  </div>
                )
              }
              expand
              bodyClass="p-0 flex flex-col min-h-0 overflow-hidden"
              onUpdateShow={(v) => {
                if (!v) onClose();
              }}
            >
              {props.children}
            </Dialog>
          }
        >
          <SwipeDrawer
            title={props.title}
            actions={props.actions}
            open={isOpen()}
            onUpdateOpen={(v) => (v ? open(props.id) : onClose())}
          >
            {props.children}
          </SwipeDrawer>
        </Show>
      }
    >
      <Show when={rendered()}>
        <div
          class="docked-panel fixed flex flex-col"
          classList={{ "z-50": isVisibleOnDesktop(), "z-40": !isVisibleOnDesktop() }}
          data-dock-mode={mode()}
          data-dock-side={side()}
          data-dock-state={entered() ? "open" : "closed"}
          style={overlayStyle()}
        >
          <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-panel border border-line bg-surface shadow-e3">
            <div class="flex h-12 shrink-0 items-center gap-2 border-line border-b px-2.5">
              <Show when={props.headerStart}>
                <div class="flex min-w-0 flex-1 items-center">{props.headerStart}</div>
              </Show>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: the title is the drag surface; the buttons beside it are controls. */}
              <div
                class="flex min-w-0 cursor-move select-none items-center gap-1.5"
                classList={{
                  "flex-1": !props.headerStart,
                  "max-w-[45%] shrink-0": !!props.headerStart,
                }}
                onPointerDown={capturePointer}
                onMouseDown={onDragStart}
              >
                <Icon class="h-3 w-3 shrink-0 text-ink-disabled" name="drag-dots" />
                <span
                  class="min-w-0 truncate font-semibold text-ink text-ui-sm"
                  title={props.title}
                >
                  {props.title}
                </span>
              </div>
              <div class="panel-close flex shrink-0 items-center gap-1">
                {props.actions}
                <IconButton
                  icon="cancel"
                  label={t("Close")}
                  class="ml-2 text-ink-subtle"
                  onClick={onClose}
                />
              </div>
            </div>

            <div class="min-h-0 flex-1 overflow-hidden">{props.children}</div>

            <Show when={mode() !== "docked"}>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer-only resize affordance; keyboard resizing has no equivalent here. */}
              <div
                class="absolute right-0 bottom-0 h-4 w-4 cursor-se-resize"
                onPointerDown={capturePointer}
                onMouseDown={onResizeCornerStart}
              >
                <Icon class="h-4 w-4 text-ink-subtle" name="resize-handle" />
              </div>
            </Show>
          </div>

          {/* The docked resize affordance sits in the gap between the panel and
              the content card, so neither surface has a handle on top of it. */}
          <Show when={mode() === "docked"}>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer-only resize affordance; keyboard resizing has no equivalent here. */}
            <div
              class="group absolute top-0 h-full w-2 cursor-ew-resize"
              classList={{
                "-left-2": side() === "right",
                "-right-2": side() !== "right",
              }}
              onPointerDown={capturePointer}
              onMouseDown={onResizeEdgeStart}
            >
              <span
                aria-hidden="true"
                class="pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-line-emphasis opacity-0 transition-[opacity,background-color] group-hover:bg-accent group-hover:opacity-100"
              />
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );
}
