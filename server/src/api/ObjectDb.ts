import { IndexedDBDatabase } from "#utils/storage.ts";

/**
 * Small, user-scoped object store backing documents.
 *
 * Lists live in the list cache; this only keeps plain objects keyed by
 * `[spaceId, id]`. Writes are serialized, optimistic writes can be rolled
 * back, and subscribers are notified per space.
 */

const OBJECT_STORE = "object";
const SLUG_INDEX = "by_slug";
const DATABASE_PREFIX = "vektor-objects-";
const LEGACY_DATABASE_PREFIX = "vektor-replica-";

export interface StoredObject {
  [column: string]: unknown;
  spaceId: string;
  id: string;
  operationId?: string;
}

export type ObjectWrite<T extends StoredObject = StoredObject> =
  | { put: T }
  | { remove: IDBValidKey[] };

type Writes = ObjectWrite[] | (() => Promise<ObjectWrite[]>);

export interface ObjectOperation {
  id: string;
  previous: Array<{
    key: IDBValidKey[];
    record: StoredObject | null;
  }>;
}

interface Subscription {
  spaceId: string | null;
  listener: () => void;
}

interface Backend {
  get(key: IDBValidKey[]): Promise<StoredObject | null>;
  getSpace(spaceId: string): Promise<StoredObject[]>;
  getBySlug(spaceId: string, slug: string): Promise<StoredObject[]>;
  getMany(keys: IDBValidKey[][]): Promise<Array<StoredObject | null>>;
  write(writes: ObjectWrite[]): Promise<void>;
  close(): void;
}

function keyOf(record: StoredObject): IDBValidKey[] {
  return [record.spaceId, record.id];
}

function spaceRange(spaceId: string): IDBKeyRange {
  return IDBKeyRange.bound([spaceId], [spaceId, []]);
}

function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `optimistic-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

class IndexedDbBackend implements Backend {
  private readonly database: IndexedDBDatabase;

  constructor(scope: string) {
    this.database = new IndexedDBDatabase({
      name: `${DATABASE_PREFIX}${scope}`,
      stores: [
        {
          name: OBJECT_STORE,
          keyPath: ["spaceId", "id"],
          indexes: [{ name: SLUG_INDEX, keyPath: ["spaceId", "slug"] }],
        },
      ],
    });
  }

  async get(key: IDBValidKey[]): Promise<StoredObject | null> {
    return await this.database.get<StoredObject>(OBJECT_STORE, key);
  }

  async getSpace(spaceId: string): Promise<StoredObject[]> {
    return await this.database.getAll<StoredObject>(OBJECT_STORE, spaceRange(spaceId));
  }

  async getBySlug(spaceId: string, slug: string): Promise<StoredObject[]> {
    return await this.database.getAllByIndex<StoredObject>(OBJECT_STORE, SLUG_INDEX, [
      spaceId,
      slug,
    ]);
  }

  async getMany(keys: IDBValidKey[][]): Promise<Array<StoredObject | null>> {
    return await this.database.getMany<StoredObject>(OBJECT_STORE, keys);
  }

  async write(writes: ObjectWrite[]): Promise<void> {
    await this.database.write(
      writes.map((write) =>
        "put" in write
          ? { store: OBJECT_STORE, put: write.put }
          : { store: OBJECT_STORE, delete: write.remove },
      ),
    );
  }

  close(): void {
    this.database.close();
  }
}

class MemoryBackend implements Backend {
  private readonly rows = new Map<string, StoredObject>();

  async get(key: IDBValidKey[]): Promise<StoredObject | null> {
    const record = this.rows.get(JSON.stringify(key));
    return record ? structuredClone(record) : null;
  }

  async getSpace(spaceId: string): Promise<StoredObject[]> {
    return [...this.rows.values()]
      .filter((record) => record.spaceId === spaceId)
      .map((record) => structuredClone(record));
  }

  async getBySlug(spaceId: string, slug: string): Promise<StoredObject[]> {
    return [...this.rows.values()]
      .filter((record) => record.spaceId === spaceId && record.slug === slug)
      .map((record) => structuredClone(record));
  }

  async getMany(keys: IDBValidKey[][]): Promise<Array<StoredObject | null>> {
    return await Promise.all(keys.map((key) => this.get(key)));
  }

  async write(writes: ObjectWrite[]): Promise<void> {
    for (const write of writes) {
      if ("put" in write) {
        this.rows.set(JSON.stringify(keyOf(write.put)), structuredClone(write.put));
      } else {
        this.rows.delete(JSON.stringify(write.remove));
      }
    }
  }

  close(): void {
    this.rows.clear();
  }
}

export class ObjectDb {
  private backend: Backend | null = null;
  private scope: string | null = null;
  private readonly subscriptions = new Set<Subscription>();
  private readonly pending = new Set<Subscription>();
  private notificationScheduled = false;
  private writeChain: Promise<unknown> = Promise.resolve();

  setScope(scope: string | null | undefined): void {
    const next = scope?.trim() || null;
    if (next === this.scope) return;

    this.backend?.close();
    this.scope = next;
    this.backend = next === null ? null : this.createBackend(next);
    if (next !== null) void purgeForeignDatabases(next);
    this.notify(null);
  }

  private createBackend(scope: string): Backend {
    return typeof indexedDB === "undefined"
      ? new MemoryBackend()
      : new IndexedDbBackend(scope);
  }

  async get<T extends StoredObject>(key: IDBValidKey[]): Promise<T | null> {
    if (!this.backend) return null;
    try {
      return (await this.backend.get(key)) as T | null;
    } catch {
      return null;
    }
  }

  async getSpace<T extends StoredObject>(spaceId: string): Promise<T[]> {
    if (!this.backend) return [];
    try {
      return (await this.backend.getSpace(spaceId)) as T[];
    } catch {
      return [];
    }
  }

  async getBySlug<T extends StoredObject>(
    spaceId: string,
    slug: string,
  ): Promise<T | null> {
    if (!this.backend) return null;
    try {
      const [record] = await this.backend.getBySlug(spaceId, slug);
      return (record as T | undefined) ?? null;
    } catch {
      return null;
    }
  }

  async getMany<T extends StoredObject>(keys: IDBValidKey[][]): Promise<Array<T | null>> {
    if (!this.backend || keys.length === 0) return [];
    try {
      return (await this.backend.getMany(keys)) as Array<T | null>;
    } catch {
      return keys.map(() => null);
    }
  }

  async writeRemote(writes: Writes): Promise<void> {
    if (!this.backend) return;

    await this.runExclusive(async () => {
      const resolved = await resolveWrites(writes);
      await this.flush(
        resolved.map((write) =>
          "put" in write ? { put: { ...write.put, operationId: undefined } } : write,
        ),
      );
    });
  }

  async writeOptimistic(writes: Writes): Promise<ObjectOperation | null> {
    if (!this.backend) return null;

    return await this.runExclusive(async () => {
      const resolved = await resolveWrites(writes);
      if (resolved.length === 0) return null;

      const id = newOperationId();
      const operation: ObjectOperation = { id, previous: [] };

      for (const write of resolved) {
        const key = "put" in write ? keyOf(write.put) : write.remove;
        operation.previous.push({
          key,
          record: await this.get(key),
        });
      }

      await this.flush(
        resolved.map((write) =>
          "put" in write ? { put: { ...write.put, operationId: id } } : write,
        ),
      );
      return operation;
    });
  }

  async rollback(operation: ObjectOperation | null): Promise<void> {
    if (!operation || !this.backend) return;

    await this.runExclusive(async () => {
      const writes: ObjectWrite[] = [];
      for (const { key, record } of operation.previous) {
        const current = await this.get(key);
        if (current?.operationId !== operation.id) continue;
        writes.push(record ? { put: record } : { remove: key });
      }
      await this.flush(writes);
    });
  }

  subscribe<T>(
    spaceId: string | null,
    read: () => Promise<T>,
    callback: (value: T) => void,
  ): () => void {
    let disposed = false;
    let reading = false;
    let missedWrite = false;

    const runRead = () => {
      if (reading) {
        missedWrite = true;
        return;
      }
      reading = true;
      void read()
        .then((value) => {
          if (!disposed) callback(value);
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
          if (!missedWrite || disposed) return;
          missedWrite = false;
          runRead();
        });
    };

    const subscription: Subscription = { spaceId, listener: runRead };
    this.subscriptions.add(subscription);
    return () => {
      disposed = true;
      this.subscriptions.delete(subscription);
      this.pending.delete(subscription);
    };
  }

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeChain.catch(() => undefined).then(operation);
    this.writeChain = run;
    return await run;
  }

  private async flush(writes: ObjectWrite[]): Promise<void> {
    if (!this.backend || writes.length === 0) return;

    try {
      await this.backend.write(writes);
    } catch {
      return;
    }

    const spaceIds = new Set(
      writes.map((write) =>
        "put" in write ? write.put.spaceId : String(write.remove[0]),
      ),
    );
    for (const spaceId of spaceIds) this.notify(spaceId);
  }

  private notify(spaceId: string | null): void {
    for (const subscription of this.subscriptions) {
      if (subscription.spaceId !== null && spaceId !== null) {
        if (subscription.spaceId !== spaceId) continue;
      }
      this.pending.add(subscription);
    }

    if (this.pending.size > 0 && !this.notificationScheduled) {
      this.notificationScheduled = true;
      queueMicrotask(() => this.drainNotifications());
    }
  }

  private drainNotifications(): void {
    this.notificationScheduled = false;
    const due = [...this.pending];
    this.pending.clear();
    for (const subscription of due) {
      if (this.subscriptions.has(subscription)) subscription.listener();
    }
  }
}

async function resolveWrites(writes: Writes): Promise<ObjectWrite[]> {
  return typeof writes === "function" ? await writes() : writes;
}

async function purgeForeignDatabases(scope: string): Promise<void> {
  if (typeof indexedDB === "undefined" || !("databases" in indexedDB)) return;

  try {
    const current = `${DATABASE_PREFIX}${scope}`;
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const ours =
        name.startsWith(DATABASE_PREFIX) || name.startsWith(LEGACY_DATABASE_PREFIX);
      if (!ours || name === current) continue;
      indexedDB.deleteDatabase(name);
    }
  } catch {}
}
