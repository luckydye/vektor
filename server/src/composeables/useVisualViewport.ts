import { createSignal, onCleanup } from "solid-js";

interface Viewport {
  width: number;
  height: number;
  offsetLeft: number;
  offsetTop: number;
}

const SETTLE_DELAY = 250;

let current: Viewport = { width: 0, height: 0, offsetLeft: 0, offsetTop: 0 };
let wired = false;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
const subscribers = new Set<(viewport: Viewport) => void>();

function measure(): Viewport {
  const vv = window.visualViewport;
  if (vv) {
    return {
      width: vv.width,
      height: vv.height,
      offsetLeft: vv.offsetLeft,
      offsetTop: vv.offsetTop,
    };
  }
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetLeft: 0,
    offsetTop: 0,
  };
}

function same(a: Viewport, b: Viewport): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.offsetLeft === b.offsetLeft &&
    a.offsetTop === b.offsetTop
  );
}

function read() {
  const next = measure();
  if (same(current, next)) return;
  current = next;
  for (const cb of subscribers) cb(current);
}

function update() {
  read();
  clearTimeout(settleTimer);
  settleTimer = setTimeout(read, SETTLE_DELAY);
}

function wire() {
  if (wired || typeof window === "undefined") return;
  wired = true;
  current = measure();

  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", update);
  window.addEventListener("orientationchange", update);
  window.addEventListener("resize", update);
  document.addEventListener("focusin", update);
  document.addEventListener("focusout", update);
}

export function useVisualViewport() {
  wire();
  const [viewport, setViewport] = createSignal<Viewport>(current);

  subscribers.add(setViewport);
  onCleanup(() => subscribers.delete(setViewport));

  return viewport;
}

export function viewportLayerStyle(viewport: Viewport) {
  return {
    top: `${viewport.offsetTop}px`,
    left: `${viewport.offsetLeft}px`,
    width: `${viewport.width}px`,
    height: `${viewport.height}px`,
  };
}
