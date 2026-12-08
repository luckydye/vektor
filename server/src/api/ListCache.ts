import {
  readStored,
  removeStored,
  subscribeStored,
  writeStored,
} from "#utils/clientStorage.ts";

/**
 * Versioned, user-scoped storage for small list responses that the UI wants to
 * paint before the network answers.
 *
 * Lists live in `localStorage` (unlike documents, which use the IndexedDB
 * replica) because they are small and need a synchronous read on the first
 * render. Writes are mirrored to other tabs through storage events.
 */

const CACHE_PREFIX = "vektor:list-cache:1";
const DEFAULT_SCOPE = "public";

type Listener<T> = (value: T | undefined) => void;

export interface CachedList<T> {
  read(): T | undefined;
  write(value: T): void;
  clear(): void;
  subscribe(callback: Listener<T>): () => void;
}

class StoredList<T> implements CachedList<T> {
  private readonly listeners = new Set<Listener<T>>();
  private unsubscribeStorage: (() => void) | null = null;

  constructor(private readonly key: string) {}

  read(): T | undefined {
    return readStored<T>(this.key) ?? undefined;
  }

  write(value: T): void {
    writeStored(this.key, value);
    this.notify();
  }

  clear(): void {
    removeStored(this.key);
    this.notify();
  }

  subscribe(callback: Listener<T>): () => void {
    this.listeners.add(callback);
    this.unsubscribeStorage ??= subscribeStored(this.key, () => this.notify());
    return () => {
      this.listeners.delete(callback);
      if (this.listeners.size > 0) return;
      this.unsubscribeStorage?.();
      this.unsubscribeStorage = null;
    };
  }

  private notify(): void {
    const value = this.read();
    for (const listener of [...this.listeners]) listener(value);
  }
}

export class ListCache {
  private scope = DEFAULT_SCOPE;
  private readonly lists = new Map<string, StoredList<unknown>>();

  setScope(scope: string | null | undefined): void {
    this.scope = scope?.trim() || DEFAULT_SCOPE;
  }

  list<T>(name: string): CachedList<T> {
    const key = `${CACHE_PREFIX}:${this.scope}:${name}`;
    let list = this.lists.get(key);
    if (!list) {
      list = new StoredList<unknown>(key);
      this.lists.set(key, list);
    }
    return list as CachedList<T>;
  }
}
