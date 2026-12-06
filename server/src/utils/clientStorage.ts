export type StorageArea = "local" | "session";

export interface StoredValueOptions<T> {
  area?: StorageArea;
  parse?: (raw: string) => T | null;
  serialize?: (value: T) => string;
}

export const storedText: StoredValueOptions<string> = {
  parse: (raw) => raw,
  serialize: (value) => value,
};

function areaStore(area: StorageArea | undefined): Storage {
  return area === "session" ? sessionStorage : localStorage;
}

export function readStored<T>(key: string, options?: StoredValueOptions<T>): T | null {
  let raw: string | null;
  try {
    raw = areaStore(options?.area).getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;

  try {
    const parse = options?.parse ?? ((value: string) => JSON.parse(value) as T);
    return parse(raw);
  } catch {
    return null;
  }
}

export function writeStored<T>(
  key: string,
  value: T,
  options?: StoredValueOptions<T>,
): void {
  try {
    const serialize = options?.serialize ?? ((next: T) => JSON.stringify(next));
    areaStore(options?.area).setItem(key, serialize(value));
  } catch {}
}

export function removeStored(key: string, area?: StorageArea): void {
  try {
    areaStore(area).removeItem(key);
  } catch {}
}

export function subscribeStored(key: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};

  const listener = (event: StorageEvent) => {
    if (event.key === key) onChange();
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}
