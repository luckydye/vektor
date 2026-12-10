export {};

type Placement = "top" | "bottom" | "left" | "right";

const OFFSET = 9;
const MARGIN = 8;

let layer: HTMLDivElement | null = null;
let activeTrigger: HTMLElement | null = null;

function ensureLayer(): HTMLDivElement {
  if (layer?.isConnected) return layer;
  layer = document.createElement("div");
  layer.className = "tooltip-layer";
  layer.setAttribute("role", "tooltip");
  layer.setAttribute("aria-hidden", "true");
  document.body.append(layer);
  return layer;
}

function placementOf(trigger: HTMLElement): Placement {
  const raw = trigger.getAttribute("data-tooltip-pos");
  return raw === "bottom" || raw === "left" || raw === "right" ? raw : "top";
}

function labelAlreadyVisible(trigger: HTMLElement, text: string): boolean {
  const walker = document.createTreeWalker(trigger, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.trim() !== text) continue;
    const holder = node.parentElement;
    if (!holder || holder.offsetParent === null) continue;
    const rect = holder.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

function position(bubble: HTMLDivElement, trigger: HTMLElement, placement: Placement) {
  const anchor = trigger.getBoundingClientRect();
  const { width, height } = bubble.getBoundingClientRect();

  let left: number;
  let top: number;
  switch (placement) {
    case "bottom":
      left = anchor.left + anchor.width / 2 - width / 2;
      top = anchor.bottom + OFFSET;
      break;
    case "left":
      left = anchor.left - width - OFFSET;
      top = anchor.top + anchor.height / 2 - height / 2;
      break;
    case "right":
      left = anchor.right + OFFSET;
      top = anchor.top + anchor.height / 2 - height / 2;
      break;
    default:
      left = anchor.left + anchor.width / 2 - width / 2;
      top = anchor.top - height - OFFSET;
  }

  const maxLeft = window.innerWidth - width - MARGIN;
  const maxTop = window.innerHeight - height - MARGIN;
  bubble.style.left = `${Math.max(MARGIN, Math.min(left, maxLeft))}px`;
  bubble.style.top = `${Math.max(MARGIN, Math.min(top, maxTop))}px`;
}

function show(trigger: HTMLElement) {
  const text = trigger.getAttribute("data-tooltip")?.trim();
  if (!text || labelAlreadyVisible(trigger, text)) {
    hide();
    return;
  }

  const bubble = ensureLayer();
  bubble.textContent = text;
  bubble.dataset.placement = placementOf(trigger);
  bubble.style.visibility = "hidden";
  bubble.dataset.open = "true";
  position(bubble, trigger, placementOf(trigger));
  bubble.style.visibility = "";
  bubble.setAttribute("aria-hidden", "false");
  activeTrigger = trigger;
}

function hide() {
  activeTrigger = null;
  if (!layer) return;
  delete layer.dataset.open;
  layer.setAttribute("aria-hidden", "true");
}

function triggerFrom(event: Event): HTMLElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof Element && node.hasAttribute("data-tooltip")) {
      return node as HTMLElement;
    }
  }
  return event.target instanceof Element
    ? event.target.closest<HTMLElement>("[data-tooltip]")
    : null;
}

let keyboardFocus = false;

document.addEventListener("pointerover", (event) => {
  if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
  const trigger = triggerFrom(event);
  if (trigger === activeTrigger) return;
  if (trigger) show(trigger);
  else hide();
});

document.addEventListener("focusin", (event) => {
  const trigger = triggerFrom(event);
  if (trigger && keyboardFocus) show(trigger);
});

document.addEventListener("keydown", () => {
  keyboardFocus = true;
});
document.addEventListener(
  "pointerdown",
  () => {
    keyboardFocus = false;
    hide();
  },
  true,
);
document.addEventListener("focusout", hide);
document.addEventListener("dragstart", hide);
window.addEventListener("scroll", hide, true);
window.addEventListener("blur", hide);
