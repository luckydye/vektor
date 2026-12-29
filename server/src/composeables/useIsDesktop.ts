import { createSignal, onCleanup } from "solid-js";

/** The opposite of `MOBILE_QUERY`, as `md` in theme.css. */
const DESKTOP_QUERY = "(width >= 48rem), not (pointer: coarse)";

export function useMediaQuery(query: string) {
  const [matches, setMatches] = createSignal(true);

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia(query);
    setMatches(mq.matches);
    const onChange = (e: MediaQueryListEvent) => {
      setMatches(e.matches);
    };
    mq.addEventListener("change", onChange);
    onCleanup(() => mq.removeEventListener("change", onChange));
  }

  return matches;
}

export function useIsDesktop() {
  return useMediaQuery(DESKTOP_QUERY);
}
