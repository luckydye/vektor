import { type Accessor, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { MOBILE_QUERY } from "#composeables/useIsMobile.ts";
import { lockScroll, unlockScroll } from "#utils/scrollLock.ts";

interface Options {
  side: "left" | "right" | "bottom";
  size: Accessor<number>;
  isOpen: Accessor<boolean>;
  setOpen: (open: boolean) => void;
  openFromScreen?: boolean;
  /**
   * Whether a drag can start at all; touches are not listened to otherwise. Defaults to always.
   * A bottom drawer's move listener blocks scrolling (see `move`), so it should only be active
   * while its panel is on screen.
   */
  active?: Accessor<boolean>;
}

interface Sample {
  time: number;
  offset: number;
}

const DRAG_THRESHOLD = 8;
const ANDROID_BACK_GESTURE_INSET = 24;

const VELOCITY_WINDOW = 80;
const FLING_VELOCITY = 0.4;
const RELEASE_CURVE = "cubic-bezier(0.25, 0.75, 0.5, 1)";
const RELEASE_SLOPE = 3;
const MIN_RELEASE_DURATION = 120;
const MAX_RELEASE_DURATION = 300;

const openDrawers = new Set<symbol>();

interface Reveal {
  progress: number;
  isDragging: boolean;
}

const [reveals, setReveals] = createSignal<ReadonlyMap<symbol, Reveal>>(new Map());

function writeReveal(id: symbol, reveal: Reveal | null) {
  setReveals((current) => {
    const next = new Map(current);
    if (reveal) next.set(id, reveal);
    else next.delete(id);
    return next;
  });
}

export function useDrawerReveal() {
  return {
    progress: () =>
      Math.max(0, ...[...reveals().values()].map((entry) => entry.progress)),
    isDragging: () => [...reveals().values()].some((entry) => entry.isDragging),
  };
}

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

export function useSwipeDrawer(options: Options) {
  const id = Symbol(options.side);
  const axis = options.side === "bottom" ? "y" : "x";
  const direction = options.side === "left" ? 1 : -1;

  const [offset, setOffset] = createSignal(0);
  const [isDragging, setIsDragging] = createSignal(false);
  const [releaseTransition, setReleaseTransition] = createSignal<string>();

  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startOffset = 0;
  let samples: Sample[] = [];
  let wheelActive = false;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;

  function isAndroidBackGestureAt(clientX: number) {
    if (!/Android/i.test(navigator.userAgent)) return false;
    return options.side === "left"
      ? clientX < ANDROID_BACK_GESTURE_INSET
      : clientX > window.innerWidth - ANDROID_BACK_GESTURE_INSET;
  }

  function isGestureExcluded(e: Event) {
    return e.composedPath().some((target) => {
      if (!(target instanceof Element)) return false;
      if (
        target.matches("a-lightbox-blur, a-track, input[type='range'], [role='slider']")
      ) {
        return true;
      }
      const style = getComputedStyle(target);
      if (axis === "x") {
        return (
          (style.overflowX === "auto" || style.overflowX === "scroll") &&
          target.scrollWidth > target.clientWidth
        );
      }
      return (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        target.scrollTop > 0
      );
    });
  }

  function start(e: TouchEvent, fromOffset: number) {
    const touch = e.changedTouches[0];
    if (
      !touch ||
      e.touches.length !== 1 ||
      !window.matchMedia(MOBILE_QUERY).matches ||
      isGestureExcluded(e)
    ) {
      return;
    }
    pointerId = touch.identifier;
    startX = touch.clientX;
    startY = touch.clientY;
    startOffset = fromOffset;
    samples = [];
    setOffset(fromOffset);
    setIsDragging(false);
    setReleaseTransition(undefined);
  }

  function startFromScreen(e: TouchEvent) {
    const touch = e.changedTouches[0];
    if (!touch || openDrawers.size > 0 || isAndroidBackGestureAt(touch.clientX)) return;
    start(e, 0);
  }

  function startFromDrawer(e: TouchEvent) {
    if (options.isOpen()) start(e, options.size());
  }

  function trackedTouch(e: TouchEvent) {
    for (let index = 0; index < e.changedTouches.length; index += 1) {
      const touch = e.changedTouches.item(index);
      if (touch?.identifier === pointerId) return touch;
    }
    return null;
  }

  function sample(time: number) {
    samples.push({ time, offset: offset() });
    while (samples.length > 2 && time - samples[0].time > VELOCITY_WINDOW) {
      samples.shift();
    }
  }

  function releaseVelocity(time: number) {
    const first = samples[0];
    const last = samples[samples.length - 1];
    if (!first || !last || last.time === first.time) return 0;
    if (time - last.time > VELOCITY_WINDOW) return 0;
    return (last.offset - first.offset) / (last.time - first.time);
  }

  function cancel() {
    pointerId = null;
    if (!isDragging()) return;
    setIsDragging(false);
    options.setOpen(options.isOpen());
  }

  function move(e: TouchEvent) {
    const touch = trackedTouch(e);
    if (!touch) return;

    const deltaX = touch.clientX - startX;
    const deltaY = touch.clientY - startY;
    const along = axis === "x" ? deltaX : deltaY;
    const across = axis === "x" ? deltaY : deltaX;
    const isOpening = startOffset === 0;
    const isTowardsTarget = direction * along * (isOpening ? 1 : -1) > 0;

    // Only a bottom drawer has to stop the page from scrolling along: sideways ones run on
    // `touch-action: pan-y` (theme.css), so their listener stays passive and page scrolling
    // never waits on this script.
    if (axis === "y" && isTowardsTarget && Math.abs(along) > Math.abs(across)) {
      if (!e.cancelable) {
        cancel();
        return;
      }
      e.preventDefault();
    }

    if (!isDragging()) {
      if (Math.abs(across) > DRAG_THRESHOLD && Math.abs(across) > Math.abs(along)) {
        pointerId = null;
        return;
      }
      if (Math.abs(along) < DRAG_THRESHOLD) return;
      if (!isTowardsTarget) {
        pointerId = null;
        return;
      }
      setIsDragging(true);
    }

    setOffset(clamp(startOffset + direction * along, 0, options.size()));
    sample(e.timeStamp);
  }

  function finishWheel() {
    if (wheelTimer !== undefined) {
      clearTimeout(wheelTimer);
      wheelTimer = undefined;
    }
    if (!wheelActive) return;
    wheelActive = false;
    const size = options.size();
    const open = offset() >= Math.min(size * 0.25, 96);
    setReleaseTransition(`translate ${MAX_RELEASE_DURATION}ms ${RELEASE_CURVE}`);
    setIsDragging(false);
    options.setOpen(open);
  }

  function wheel(e: WheelEvent) {
    if (axis !== "x" || !window.matchMedia(MOBILE_QUERY).matches) return;
    const horizontal = -e.deltaX;
    if (!wheelActive) {
      if (openDrawers.size > 0 || options.isOpen()) return;
      if (Math.abs(horizontal) <= Math.abs(e.deltaY) || Math.abs(horizontal) < 1) return;
      if (direction * horizontal <= 0 || isGestureExcluded(e)) return;
      wheelActive = true;
      setReleaseTransition(undefined);
      setIsDragging(true);
      setOffset(0);
    }
    if (e.cancelable) e.preventDefault();
    setOffset(clamp(offset() + direction * horizontal, 0, options.size()));
    if (wheelTimer !== undefined) clearTimeout(wheelTimer);
    wheelTimer = setTimeout(finishWheel, 100);
  }

  function end(e: TouchEvent) {
    if (!trackedTouch(e)) return;
    pointerId = null;
    if (!isDragging()) return;

    const size = options.size();
    const velocity = releaseVelocity(e.timeStamp);
    const open =
      Math.abs(velocity) > FLING_VELOCITY ? velocity > 0 : offset() >= size / 2;
    const distance = open ? size - offset() : offset();
    const speed = open ? velocity : -velocity;
    const duration =
      speed > 0
        ? clamp(
            (RELEASE_SLOPE * distance) / speed,
            MIN_RELEASE_DURATION,
            MAX_RELEASE_DURATION,
          )
        : MAX_RELEASE_DURATION;

    setReleaseTransition(`translate ${Math.round(duration)}ms ${RELEASE_CURVE}`);
    setIsDragging(false);
    options.setOpen(open);
  }

  const translate = () => {
    if (!isDragging()) return undefined;
    const shift = -direction * (options.size() - offset());
    return axis === "x" ? `${shift}px 0` : `0 ${shift}px`;
  };

  const transition = () => (isDragging() ? "none" : releaseTransition());

  let holdsScrollLock = false;
  function applyOpenState(open: boolean) {
    if (open) openDrawers.add(id);
    else openDrawers.delete(id);

    if (open && !holdsScrollLock) {
      lockScroll();
      holdsScrollLock = true;
    } else if (!open && holdsScrollLock) {
      unlockScroll();
      holdsScrollLock = false;
    }
  }

  if (options.openFromScreen) {
    createEffect(() => applyOpenState(options.isOpen()));
  }

  if (axis === "x") {
    createEffect(() => {
      const revealed = isDragging()
        ? offset() / options.size()
        : options.isOpen()
          ? 1
          : 0;
      writeReveal(id, { progress: revealed, isDragging: isDragging() });
    });
  }

  function listenToTouches() {
    if (options.openFromScreen) {
      document.addEventListener("touchstart", startFromScreen, { capture: true });
    }
    // A non-passive move listener makes every scroll on the page wait for this script, so only
    // a bottom drawer (which must stop the page scrolling along) registers one.
    document.addEventListener("touchmove", move, {
      capture: true,
      passive: axis === "x",
    });
    document.addEventListener("touchend", end, { capture: true });
    document.addEventListener("touchcancel", end, { capture: true });
  }

  function stopListeningToTouches() {
    document.removeEventListener("touchstart", startFromScreen, true);
    document.removeEventListener("touchmove", move, true);
    document.removeEventListener("touchend", end, true);
    document.removeEventListener("touchcancel", end, true);
    pointerId = null;
  }

  onMount(() => {
    createEffect(() => {
      if (!(options.active?.() ?? true)) return;
      listenToTouches();
      onCleanup(stopListeningToTouches);
    });

    // Trackpad swipes open a sideways drawer in a narrow window. The wheel listener has to be
    // able to cancel, which blocks wheel scrolling, so it is only there while the window is.
    if (options.openFromScreen && axis === "x") {
      const narrow = window.matchMedia(MOBILE_QUERY);
      const updateWheel = () => {
        if (narrow.matches) {
          document.addEventListener("wheel", wheel, { capture: true, passive: false });
        } else {
          document.removeEventListener("wheel", wheel, true);
        }
      };
      updateWheel();
      narrow.addEventListener("change", updateWheel);
      onCleanup(() => {
        narrow.removeEventListener("change", updateWheel);
        document.removeEventListener("wheel", wheel, true);
      });
    }

    onCleanup(() => {
      if (wheelTimer !== undefined) clearTimeout(wheelTimer);
      applyOpenState(false);
      writeReveal(id, null);
    });
  });

  return { offset, isDragging, translate, transition, startFromDrawer };
}
