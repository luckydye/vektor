import { IndexedDBDatabase } from "#utils/storage.ts";

/**
 * Durable, user-scoped storage for edits the server has not yet persisted.
 *
 * Every live editor claims an owner id and holds a Web Lock on it while it
 * runs. Entries whose owner lock is free belong to a closed tab, a reload or
 * an editor that was left, and are adopted by exactly one tab, which replays
 * them to the server.
 */

const STORE = "entry";
const DATABASE_PREFIX = "vektor-outbox-";
const LOCK_PREFIX = "vektor-outbox:";

export type OutboxEntry =
  | {
      spaceId: string;
      documentId: string;
      owner: string;
      id: string;
      kind: "canvas";
      order: number;
      records: Uint8Array[];
    }
  | {
      spaceId: string;
      documentId: string;
      owner: string;
      id: "text";
      kind: "text";
      generation: string;
      base: Uint8Array;
      mine: Uint8Array;
      clients: number[];
    };

export interface OutboxOwner {
  readonly id: string;
  release(): void;
}

function documentRange(spaceId: string, documentId?: string): IDBKeyRange {
  return documentId === undefined
    ? IDBKeyRange.bound([spaceId], [spaceId, []])
    : IDBKeyRange.bound([spaceId, documentId], [spaceId, documentId, []]);
}

/** Locks an owner id until released, or returns null when someone else holds it. */
function hold(id: string): Promise<OutboxOwner | null> {
  return new Promise((resolve, reject) => {
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    navigator.locks
      .request(`${LOCK_PREFIX}${id}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        resolve({ id, release });
        return held;
      })
      .catch(reject);
  });
}

export class Outbox {
  private database: IndexedDBDatabase | null = null;
  private scope: string | null = null;
  private orders = 0;

  setScope(scope: string | null | undefined): void {
    const next = scope?.trim() || null;
    if (next === this.scope) return;
    this.database?.close();
    this.scope = next;
    this.database =
      next === null
        ? null
        : new IndexedDBDatabase({
            name: `${DATABASE_PREFIX}${next}`,
            stores: [{ name: STORE, keyPath: ["spaceId", "documentId", "owner", "id"] }],
          });
  }

  private db(): IndexedDBDatabase {
    if (!this.database) throw new Error("The outbox has no user scope");
    return this.database;
  }

  get ready(): boolean {
    return this.database !== null;
  }

  async claim(): Promise<OutboxOwner> {
    const owner = await hold(crypto.randomUUID());
    if (!owner) throw new Error("A fresh outbox owner was already locked");
    return owner;
  }

  nextOrder(): number {
    this.orders = Math.max(this.orders + 1, Date.now() * 1000);
    return this.orders;
  }

  async put(entry: OutboxEntry): Promise<void> {
    await this.db().write([{ store: STORE, put: entry }]);
  }

  async remove(
    entry: Pick<OutboxEntry, "spaceId" | "documentId" | "owner" | "id">,
  ): Promise<void> {
    await this.db().write([
      { store: STORE, delete: [entry.spaceId, entry.documentId, entry.owner, entry.id] },
    ]);
  }

  async documents(
    spaceId: string,
  ): Promise<{ documentId: string; kind: OutboxEntry["kind"] }[]> {
    const entries = await this.db().getAll<OutboxEntry>(STORE, documentRange(spaceId));
    const seen = new Map<string, OutboxEntry["kind"]>();
    for (const entry of entries) seen.set(entry.documentId, entry.kind);
    return [...seen].map(([documentId, kind]) => ({ documentId, kind }));
  }

  /**
   * Takes over every entry of a document whose owner is gone. The returned
   * owners stay locked until released, so no other tab replays them meanwhile.
   */
  async adopt(
    spaceId: string,
    documentId: string,
  ): Promise<{ owner: OutboxOwner; entries: OutboxEntry[] }[]> {
    const entries = await this.db().getAll<OutboxEntry>(
      STORE,
      documentRange(spaceId, documentId),
    );
    const byOwner = new Map<string, OutboxEntry[]>();
    for (const entry of entries) {
      byOwner.set(entry.owner, [...(byOwner.get(entry.owner) ?? []), entry]);
    }
    const adopted: { owner: OutboxOwner; entries: OutboxEntry[] }[] = [];
    for (const id of byOwner.keys()) {
      const owner = await hold(id);
      if (!owner) continue;
      const current = await this.db().getAll<OutboxEntry>(
        STORE,
        documentRange(spaceId, documentId),
      );
      const mine = current.filter((entry) => entry.owner === id);
      if (mine.length === 0) {
        owner.release();
        continue;
      }
      adopted.push({ owner, entries: mine });
    }
    return adopted;
  }
}
