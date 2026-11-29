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
  useDockedWindows,
} from "#composeables/useDockedWindows.ts";
import { useIsDesktop } from "#composeables/useIsDesktop.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import {
  useVisualViewport,
  viewportLayerStyle,
} from "#composeables/useVisualViewport.ts";
import { getInsets, type Insets, onInsets } from "#utils/insets.ts";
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
  /** On mobile, render as a drawer on the right edge that a left swipe anywhere opens. */
  swipeToOpen?: boolean;
  /** Content for the left side of the header, such as a view switcher. */
  headerStart?: JSX.Element;
  /** Controls shown in the header, before the close button. */
  actions?: JSX.Element;
  children?: JSX.Element;
}

const DOCK_THRESHOLD = 100;
const DOCK_MARGIN = 6;
const MIN_WIDTH = 280;
const MIN_HEIGHT = 200;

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
  const width = createMemo(() => state()?.width ?? props.defaultWidth ?? 380);

  const [floatX, setFloatX] = createSignal(100);
  const [floatY, setFloatY] = createSignal(100);
  const [floatW, setFloatW] = createSignal(props.defaultWidth ?? 380);
  const [floatH, setFloatH] = createSignal(600);

  const [insets, setInsets] = createSignal<Insets>(getInsets());

  const isDesktop = useIsDesktop();
  const viewport = useVisualViewport();

  function sidebarOffset(): number {
    return isDesktop() ? insets().sidebar : 0;
  }

  function precedingWidth(): number {
    const list = side() === "left" ? leftWindows() : rightWindows();
    const idx = list.findIndex((w) => w.id === props.id);
    return list.slice(0, Math.max(0, idx)).reduce((sum, w) => sum + w.width, 0);
  }

  function dockedLeft(): number {
    if (side() === "left") return sidebarOffset() + precedingWidth();
    return viewport().width - DOCK_MARGIN - precedingWidth() - width();
  }

  const overlayStyle = createMemo<JSX.CSSProperties>(() => {
    if (mode() === "docked") {
      const base = {
        top: `${viewport().offsetTop + DOCK_MARGIN}px`,
        width: `${width()}px`,
        height: `${viewport().height - DOCK_MARGIN * 2}px`,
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
      windowStartY = DOCK_MARGIN;
      setFloatX(windowStartX);
      setFloatY(windowStartY);
      setFloatW(width());
      setFloatH(viewport().height - DOCK_MARGIN * 2);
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

  function onResizeEdgeStart(e: MouseEvent) {
    resizing = true;
    resizeEdge = "inner";
    resizeStartX = e.clientX;
    resizeStartY = e.clientY;
    resizeStartW = width();
    resizeStartH = floatH();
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
      const newY = Math.max(0, windowStartY + (e.clientY - dragStartY));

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
        const newW = Math.max(MIN_WIDTH, resizeStartW + dx * dir);
        setWidth(props.id, newW);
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

  // Keeps a floating panel inside the on-screen area when it shrinks — a window
  // resize, or a keyboard covering the lower part of the viewport.
  function clampFloating() {
    if (mode() !== "floating") return;
    const maxX = viewport().width - floatW() - DOCK_MARGIN;
    if (floatX() > maxX) setFloatX(Math.max(0, maxX));
    setFloatH(
      Math.min(floatH(), Math.max(MIN_HEIGHT, viewport().height - DOCK_MARGIN * 2)),
    );
    const maxY = viewport().height - floatH() - DOCK_MARGIN;
    if (floatY() > maxY) setFloatY(Math.max(0, maxY));
  }

  createEffect(on(viewport, clampFloating, { defer: true }));

  function onClose() {
    close(props.id);
  }

  onMount(() => {
    register(props.id, {
      mode: props.defaultMode ?? "docked",
      side: props.defaultSide ?? "right",
      width: props.defaultWidth ?? 380,
    });

    const stopInsets = onInsets(setInsets);

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);

    onCleanup(() => {
      deregister(props.id);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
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
      <Show when={isOpen()}>
        <div
          class="docked-panel fixed z-50 flex flex-col overflow-hidden rounded-lg border border-neutral-100 bg-neutral-10 shadow-xl"
          style={overlayStyle()}
        >
          <div class="flex h-12 shrink-0 items-center gap-2 border-neutral-100 border-b px-2.5">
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
              onMouseDown={onDragStart}
            >
              <Icon class="h-3 w-3 shrink-0 text-neutral-300" name="drag-dots" />
              <span
                class="min-w-0 truncate font-semibold text-neutral-800 text-size-small"
                title={props.title}
              >
                {props.title}
              </span>
            </div>
            <div class="panel-close flex shrink-0 items-center gap-0.5">
              {props.actions}
              <IconButton
                icon="cancel"
                label={t("Close")}
                class="text-neutral-400"
                onClick={onClose}
              />
            </div>
          </div>

          <div class="min-h-0 flex-1 overflow-hidden">{props.children}</div>

          <Show
            when={mode() === "docked"}
            fallback={
              // biome-ignore lint/a11y/noStaticElementInteractions: a pointer-only resize affordance; keyboard resizing has no equivalent here.
              <div
                class="absolute right-0 bottom-0 h-4 w-4 cursor-se-resize"
                onMouseDown={onResizeCornerStart}
              >
                <Icon class="h-4 w-4 text-neutral-400" name="resize-handle" />
              </div>
            }
          >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer-only resize affordance; keyboard resizing has no equivalent here. */}
            <div
              class="absolute top-0 h-full w-1.5 cursor-ew-resize transition-colors hover:bg-primary-200/30"
              classList={{ "left-0": side() === "right", "right-0": side() !== "right" }}
              onMouseDown={onResizeEdgeStart}
            />
          </Show>
        </div>
      </Show>
    </Show>
  );
}
