import { createSignal, onCleanup, onMount } from "solid-js";

/** The phone layout, as `max-md` in theme.css. */
export const MOBILE_QUERY = "(width < 48rem) and (pointer: coarse)";

export function useIsMobile() {
  const [isMobile, setIsMobile] = createSignal(false);
  onMount(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const update = () => setIsMobile(query.matches);
    update();
    query.addEventListener("change", update);
    onCleanup(() => query.removeEventListener("change", update));
  });
  return isMobile;
}
