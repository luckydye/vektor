interface CanvasThemeColors {
  gridMajor: string;
  gridMinor: string;
  ink: string;
  chromeText: string;
}

const CANVAS_THEME_FALLBACKS: CanvasThemeColors = {
  gridMajor: "rgba(24, 24, 27, 0.12)",
  gridMinor: "rgba(24, 24, 27, 0.07)",
  ink: "#18181b",
  chromeText: "#5b45b8",
};

function cssVar(
  source: Element | null | undefined,
  name: string,
  fallback: string,
): string {
  if (typeof window === "undefined") return fallback;
  const element = source ?? document.documentElement;
  return getComputedStyle(element).getPropertyValue(name).trim() || fallback;
}

export function readCanvasTheme(
  source: Element | null | undefined,
  fallbacks: Partial<CanvasThemeColors> = {},
): CanvasThemeColors {
  const resolved = { ...CANVAS_THEME_FALLBACKS, ...fallbacks };
  return {
    gridMajor: cssVar(source, "--canvas-grid-major", resolved.gridMajor),
    gridMinor: cssVar(source, "--canvas-grid-minor", resolved.gridMinor),
    ink: cssVar(source, "--canvas-ink-color", resolved.ink),
    chromeText: cssVar(source, "--canvas-section-title-text", resolved.chromeText),
  };
}

export function isDarkMode(): boolean {
  if (typeof window === "undefined") return false;
  const theme = document.documentElement.getAttribute("data-theme");
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}
