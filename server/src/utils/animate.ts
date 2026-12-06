const ENTER: Keyframe[] = [
  { opacity: 0, transform: "translateY(8px)" },
  { opacity: 1, transform: "none" },
];

const EXIT: Keyframe[] = [
  { opacity: 1, transform: "none" },
  { opacity: 0, transform: "translateY(-4px)" },
];

const TIMING: KeyframeAnimationOptions = { duration: 200, easing: "ease" };

export const EXIT_TIMEOUT_MS = 400;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function animateIn(el: HTMLElement): void {
  if (prefersReducedMotion() || typeof el.animate !== "function") return;
  el.animate(ENTER, TIMING);
}

export function animateTabPanel(el: HTMLElement, direction: "next" | "previous"): void {
  if (prefersReducedMotion() || typeof el.animate !== "function") return;

  for (const animation of el.getAnimations()) animation.cancel();

  const easing =
    getComputedStyle(document.documentElement)
      .getPropertyValue("--emphasized-curve")
      .trim() || "ease-out";

  el.animate(
    [
      { opacity: 0, transform: `translateX(${direction === "next" ? 8 : -8}px)` },
      { opacity: 1, transform: "translateX(0)" },
    ],
    { duration: 180, easing },
  );
}

export async function animateOut(el: HTMLElement): Promise<void> {
  if (prefersReducedMotion() || typeof el.animate !== "function") return;
  try {
    await el.animate(EXIT, TIMING).finished;
  } catch {}
}
