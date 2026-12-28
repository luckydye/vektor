import { type Accessor, createSignal, onCleanup, onMount } from "solid-js";

interface Options {
  element: () => HTMLElement | undefined;
  enabled: Accessor<boolean>;
  onReveal: () => void;
}

const REVEAL_PULL = 180;
const MAX_OFFSET = 96;
const TOUCH_SLOP = 8;
const WHEEL_GAP_MS = 140;
const MAX_MOMENTUM_MS = 1200;

function scrollsItself(event: Event, root: HTMLElement): boolean {
  return event
    .composedPath()
    .some(
      (node) =>
        node instanceof HTMLElement &&
        node !== root &&
        node.scrollHeight > node.clientHeight &&
        getComputedStyle(node).overflowY === "auto",
    );
}

/** Pulling down, by touch or by scrolling up, stretches the view until it lets go and reveals what is above. */
export function usePullToReveal(options: Options) {
  const [pull, setPull] = createSignal(0);
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let touchStart: { x: number; y: number } | null = null;
  let momentum: { since: number; last: number; delta: number } | null = null;

  function onWheel(event: WheelEvent) {
    const now = performance.now();
    const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);

    // The flick that revealed the view must not go on to scroll it.
    if (momentum) {
      const coasting =
        now - momentum.last < WHEEL_GAP_MS &&
        now - momentum.since < MAX_MOMENTUM_MS &&
        delta < 0 &&
        Math.abs(delta) <= momentum.delta * 1.5;
      if (coasting) {
        momentum.last = now;
        momentum.delta = Math.abs(delta);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      momentum = null;
    }

    const root = options.element();
    if (!root || !options.enabled() || event.ctrlKey || scrollsItself(event, root))
      return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    clearTimeout(settleTimer);
    const next = Math.max(0, pull() - delta);
    if (next >= REVEAL_PULL) {
      momentum = { since: now, last: now, delta: Math.abs(delta) };
      options.onReveal();
      setPull(0);
      return;
    }
    setPull(next);
    settleTimer = setTimeout(() => setPull(0), WHEEL_GAP_MS);
  }

  function onTouchStart(event: TouchEvent) {
    const root = options.element();
    const touch = event.touches[0];
    touchStart =
      root &&
      options.enabled() &&
      event.touches.length === 1 &&
      !scrollsItself(event, root)
        ? { x: touch.clientX, y: touch.clientY }
        : null;
    setPull(0);
  }

  function onTouchMove(event: TouchEvent) {
    if (!touchStart) return;
    const touch = event.touches[0];
    const x = Math.abs(touch.clientX - touchStart.x);
    const y = touch.clientY - touchStart.y;
    if (pull() === 0) {
      if (Math.max(x, Math.abs(y)) < TOUCH_SLOP) return;
      if (y < x) {
        touchStart = null;
        return;
      }
    }
    event.preventDefault();
    // A finger has less room than a wheel, so each pixel counts for more.
    setPull(Math.max(0, y - TOUCH_SLOP) * 1.5);
  }

  function onTouchEnd() {
    if (!touchStart) return;
    touchStart = null;
    if (pull() >= REVEAL_PULL && options.enabled()) options.onReveal();
    setPull(0);
  }

  function onTouchCancel() {
    touchStart = null;
    setPull(0);
  }

  onMount(() => {
    const root = options.element();
    if (!root) throw new Error("usePullToReveal needs its element on mount");
    root.addEventListener("wheel", onWheel, { passive: false, capture: true });
    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    root.addEventListener("touchend", onTouchEnd);
    root.addEventListener("touchcancel", onTouchCancel);
    onCleanup(() => {
      clearTimeout(settleTimer);
      root.removeEventListener("wheel", onWheel, { capture: true });
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", onTouchCancel);
    });
  });

  const active = () => (options.enabled() ? pull() : 0);
  return {
    /** 0 at rest, 1 once letting go reveals. */
    progress: () => Math.min(1, active() / REVEAL_PULL),
    /** How far the view stretches, in pixels: less and less the further it is pulled. */
    offset: () => MAX_OFFSET * (1 - Math.exp(-active() / 140)),
  };
}
