import { readStored, storedText } from "#utils/clientStorage.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  parseSidebarWidth,
  SIDEBAR_WIDTH_KEY,
} from "#utils/sidebarState.ts";

export interface Insets {
  sidebar: number;
  left: number;
  right: number;
}

let sidebar = DEFAULT_SIDEBAR_WIDTH;
let leftDock = 0;
let rightDock = 0;
let wired = false;
const subscribers = new Set<(insets: Insets) => void>();

function readSavedSidebar(): number {
  return parseSidebarWidth(readStored(SIDEBAR_WIDTH_KEY, storedText));
}

function snapshot(): Insets {
  return { sidebar, left: sidebar + leftDock, right: rightDock };
}

function notify() {
  const s = snapshot();
  for (const cb of subscribers) cb(s);
}

function wire() {
  if (wired || typeof window === "undefined") return;
  wired = true;
  sidebar = readSavedSidebar();

  window.addEventListener("sidebar:resize", (e) => {
    const w = (e as CustomEvent<{ width?: number }>).detail?.width;
    if (typeof w === "number") sidebar = w;
    notify();
  });
}

export function getInsets(): Insets {
  return snapshot();
}

/** `--titlebar-height`, for what is placed by script. */
export function titleBarHeight(): number {
  return document.documentElement.dataset.titleBar === undefined ? 0 : 48;
}

export function setDockInsets(left: number, right: number) {
  wire();
  if (left === leftDock && right === rightDock) return;
  leftDock = left;
  rightDock = right;
  notify();
}

export function onInsets(cb: (insets: Insets) => void): () => void {
  wire();
  subscribers.add(cb);
  cb(snapshot());
  return () => {
    subscribers.delete(cb);
  };
}

function bindInsets(el: HTMLElement): () => void {
  return onInsets((s) => {
    el.style.setProperty("--inset-left", `${s.left}px`);
    el.style.setProperty("--inset-right", `${s.right}px`);
  });
}

if (
  typeof customElements !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  !customElements.get("inset-view")
) {
  customElements.define(
    "inset-view",
    class InsetView extends HTMLElement {
      private unsub?: () => void;
      connectedCallback() {
        this.unsub = bindInsets(this);
      }
      disconnectedCallback() {
        this.unsub?.();
        this.unsub = undefined;
      }
    },
  );
}
