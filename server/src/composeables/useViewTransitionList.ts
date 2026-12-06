import { type Accessor, createEffect, createSignal, on } from "solid-js";
import { withViewTransition } from "#utils/viewTransition.ts";

export function useViewTransitionList<T>(
  source: Accessor<T[]>,
  keyOf: (item: T) => string,
): Accessor<T[]> {
  const [items, setItems] = createSignal<T[]>(source(), { equals: false });
  let keys = source().map(keyOf).join(" ");
  let running = false;

  createEffect(
    on(
      source,
      (next) => {
        const nextKeys = next.map(keyOf).join(" ");
        if (nextKeys === keys) {
          setItems(next);
          return;
        }
        keys = nextKeys;

        if (running) {
          setItems(next);
          return;
        }
        running = true;
        void withViewTransition(() => {
          setItems(next);
        }).finally(() => {
          running = false;
        });
      },
      { defer: true },
    ),
  );

  return items;
}
