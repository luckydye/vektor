export function createWatchers() {
  const previous = new Map<string, unknown>();

  return function watch<T>(
    key: string,
    value: T,
    run: (value: T, previous: T | undefined) => void,
    options?: { immediate?: boolean },
  ): void {
    const seen = previous.has(key);
    const before = previous.get(key) as T | undefined;
    previous.set(key, value);
    if (seen && Object.is(before, value)) return;
    if (!seen && !options?.immediate) return;
    run(value, before);
  };
}

/** Keeps the computed value until one of the key's values changes identity. */
export function memo<T>(key: () => readonly unknown[], compute: () => T): () => T {
  let current: { key: readonly unknown[]; value: T } | null = null;
  return () => {
    const next = key();
    if (!current || !sameItems(current.key, next)) {
      current = { key: next, value: compute() };
    }
    return current.value;
  };
}

export function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
}

export function indexById<T extends { id: string }>(): (
  items: readonly T[],
) => ReadonlyMap<string, T> {
  let source: readonly T[] | null = null;
  let index: ReadonlyMap<string, T> = new Map();
  return (items) => {
    if (items !== source) {
      source = items;
      index = new Map(items.map((item) => [item.id, item]));
    }
    return index;
  };
}

const liveCanvases = new Set<() => void>();

export function registerCanvas(repaint: () => void): () => void {
  liveCanvases.add(repaint);
  return () => {
    liveCanvases.delete(repaint);
  };
}

interface SharedValue<T> {
  get(): T;
  set(value: T): void;
}

export function shared<T>(initial: T): SharedValue<T> {
  let current = initial;
  return {
    get: () => current,
    set(value: T) {
      if (Object.is(current, value)) return;
      current = value;
      for (const repaint of [...liveCanvases]) repaint();
    },
  };
}
