import { onCleanup, onMount } from "solid-js";

interface Options {
  isOpen: () => boolean;
  step: (offset: number) => void;
}

const SWIPE_DISTANCE = 48;

/** Steps through an open lightbox with the arrow keys and sideways swipes. */
export function useLightboxNavigation(options: Options) {
  let swipeStart: { x: number; y: number } | null = null;

  function onKeyDown(event: KeyboardEvent) {
    if (!options.isOpen()) return;

    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (offset === 0) return;

    event.preventDefault();
    options.step(offset);
  }

  function onTouchStart(event: TouchEvent) {
    // A second finger pinches, and on a zoomed page one finger pans.
    const isSwipe =
      options.isOpen() &&
      event.touches.length === 1 &&
      (window.visualViewport?.scale ?? 1) === 1;
    const touch = event.touches[0];
    swipeStart = isSwipe ? { x: touch.clientX, y: touch.clientY } : null;
  }

  function onTouchEnd(event: TouchEvent) {
    if (!swipeStart) return;

    const end = event.changedTouches[0];
    const deltaX = end.clientX - swipeStart.x;
    const deltaY = end.clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(deltaX) < SWIPE_DISTANCE || Math.abs(deltaX) <= Math.abs(deltaY)) return;

    options.step(deltaX < 0 ? 1 : -1);
  }

  onMount(() => {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
    });
  });
}
