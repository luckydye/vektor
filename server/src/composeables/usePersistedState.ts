import { type Accessor, createEffect, createSignal, onMount } from "solid-js";
import {
  readStored,
  type StoredValueOptions,
  writeStored,
} from "#utils/clientStorage.ts";

export interface PersistedStateOptions<T> extends StoredValueOptions<T> {
  key: Accessor<string | null> | string;
  fallback: T;
  canApply?: (value: T) => boolean;
  onAdopt?: (value: T) => void;
}

export interface PersistedState<T> {
  value: Accessor<T>;
  restored: Accessor<boolean>;
  commit: (next: T) => void;
  set: (next: T) => void;
  restore: () => void;
}

export function usePersistedState<T>(
  options: PersistedStateOptions<T>,
): PersistedState<T> {
  const keyOption = options.key;
  const key: Accessor<string | null> =
    typeof keyOption === "function" ? keyOption : () => keyOption;
  const [value, setValue] = createSignal<T>(options.fallback);
  const [pending, setPending] = createSignal<{ value: T } | null>(null);
  const [mounted, setMounted] = createSignal(false);
  const [restored, setRestored] = createSignal(false);

  onMount(() => setMounted(true));

  function arm(storageKey: string) {
    const stored = readStored<T>(storageKey, options);
    setPending(stored === null ? null : { value: stored });
    setRestored(true);
  }

  let armedKey: string | null | undefined;

  createEffect(() => {
    if (!mounted()) return;
    const storageKey = key();
    if (storageKey === armedKey) return;

    if (armedKey !== undefined) {
      options.onAdopt?.(options.fallback);
      setValue(() => options.fallback);
    }
    armedKey = storageKey;
    if (storageKey === null) {
      setPending(null);
      setRestored(true);
    } else {
      arm(storageKey);
    }
  });

  createEffect(() => {
    const candidate = pending();
    if (!candidate) return;
    if (options.canApply && !options.canApply(candidate.value)) return;

    setPending(null);
    options.onAdopt?.(candidate.value);
    setValue(() => candidate.value);
  });

  return {
    value,
    restored,

    commit(next: T) {
      setPending(null);
      setValue(() => next);
      const storageKey = key();
      if (storageKey !== null) writeStored(storageKey, next, options);
    },

    set(next: T) {
      setValue(() => next);
    },

    restore() {
      const storageKey = key();
      if (storageKey !== null) arm(storageKey);
    },
  };
}
