import { createEffect } from "solid-js";
import { type MaybeAccessor, useSpace } from "./useSpace.ts";

export function usePageTitle(title: MaybeAccessor<string | null | undefined>): void {
  const { currentSpace } = useSpace();

  createEffect(() => {
    if (typeof document === "undefined") return;
    const resolved = typeof title === "function" ? title() : title;
    const parts = [resolved, currentSpace()?.name, "Vektor"].filter(Boolean);
    document.title = parts.join(" - ");
  });
}
