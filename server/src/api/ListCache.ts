import { IndexedDBDatabase } from "#utils/storage.ts";

/**
 * User-scoped storage for small list responses that the UI wants to paint
 * before the network answers.
 *
 * Lists live in IndexedDB rather than localStorage: the payloads can grow
 * (hundreds of documents), reads/writes are asynchronous so they never block
 * the main thread, and the quota is much larger. document bodies stay in the
 * replica database; this only holds list snapshots.
 */

const DATABASE_NAME = "vektor-list-cache";
const STORE_NAME = "lists";
const CHANNEL_NAME = "vektor-list-cache";
const DEFAULT_SCOPE = "public";

type Listener<T> = (value: T | undefined) => void;

interface ListRecord<T> {
  key: string;
  value: T;
  updatedAt: number;
}

export interface CachedList<T> {
  read(): Promise<T | undefined>;
  write(value: T): Promise<void>;
  clear(): Promise<void>;
  subscribe(callback: Listener<T>): () => void;
}

class StoredList<T> {
  private readonly listeners = new Set<Listener<T>>();

  constructor(
    private readonly db: IndexedDBDatabase,
    readonly key: string,
    private readonly onChanged: (key: string) => void,
  ) {}

  async read(): Promise<T | undefined> {
    try {
      const record = await this.db.get<ListRecord<T>>(STORE_NAME, this.key);
      return record?.value;
    } catch {
      return undefined;
    }
  }

  async write(value: T): Promise<void> {
    try {
      await this.db.write([
        {
          store: STORE_NAME,
          put: { key: this.key, value, updatedAt: Date.now() } satisfies ListRecord<T>,
        },
      ]);
    } catch {
      // A blocked or unavailable cache must never break the fetch.
    }
    this.notify(value);
    this.onChanged(this.key);
  }

  async clear(): Promise<void> {
    try {
      await this.db.write([{ store: STORE_NAME, delete: this.key }]);
    } catch {
      // Ignore cache failures.
    }
    this.notify(undefined);
    this.onChanged(this.key);
  }

  subscribe(callback: Listener<T>): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  notify(value: T | undefined): void {
    for (const listener of [...this.listeners]) listener(value);
  }
}

export class ListCache {
  private scope = DEFAULT_SCOPE;
  private readonly db = new IndexedDBDatabase({
    name: DATABASE_NAME,
    stores: [{ name: STORE_NAME, keyPath: "key" }],
  });
  private readonly lists = new Map<string, StoredList<unknown>>();
  private readonly channel: BroadcastChannel | null =
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL_NAME);

  constructor() {
    if (!this.channel) return;
    this.channel.addEventListener(
      "message",
      (event: MessageEvent<{ key?: unknown; spaceId?: unknown }>) => {
        if (typeof event.data?.spaceId === "string") {
          void this.clearSpaceKeys(event.data.spaceId, false);
          return;
        }
        const key = event.data?.key;
        if (typeof key !== "string") return;
        const list = this.lists.get(key);
        if (!list) return;
        void list
          .read()
          .then((value) => list.notify(value))
          .catch(() => undefined);
      },
    );
  }

  setScope(scope: string | null | undefined): void {
    this.scope = scope?.trim() || DEFAULT_SCOPE;
  }

  async clearSpace(spaceId: string): Promise<void> {
    await this.clearSpaceKeys(spaceId, true);
  }

  private async clearSpaceKeys(spaceId: string, broadcast: boolean): Promise<void> {
    let keys: string[] = [];
    try {
      const records = await this.db.getAll<ListRecord<unknown>>(STORE_NAME);
      keys = records
        .map((record) => record.key)
        .filter((key) => key.includes(`:${spaceId}`));
      if (keys.length > 0) {
        await this.db.write(keys.map((key) => ({ store: STORE_NAME, delete: key })));
      }
    } catch {
      // Ignore cache failures.
    }

    for (const list of this.lists.values()) {
      if (list.key.includes(`:${spaceId}`)) list.notify(undefined);
    }
    if (broadcast) this.channel?.postMessage({ spaceId });
  }

  list<T>(name: string): CachedList<T> {
    const key = `${this.scope}:${name}`;
    let list = this.lists.get(key);
    if (!list) {
      list = new StoredList<unknown>(this.db, key, (changed) =>
        this.notifyOtherTabs(changed),
      );
      this.lists.set(key, list);
    }
    return list as CachedList<T>;
  }

  private notifyOtherTabs(key: string): void {
    this.channel?.postMessage({ key });
  }
}
