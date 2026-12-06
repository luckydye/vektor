export interface IndexConfig {
  name: string;
  keyPath: string | string[];
  unique?: boolean;
}

export interface StoreConfig {
  dbName: string;
  storeName: string;
  keyPath: string | string[];
  indexes?: IndexConfig[];
  version?: number;
}

export interface DatabaseStoreConfig {
  name: string;
  keyPath: string | string[];
  indexes?: IndexConfig[];
}

export interface DatabaseConfig {
  name: string;
  stores: DatabaseStoreConfig[];
}

function sameKeyPath(a: string | string[] | null, b: string | string[]): boolean {
  if (a === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((part, i) => part === b[i]);
  }
  return a === b;
}

function matchesDeclaration(live: IDBIndex, declared: IndexConfig): boolean {
  return (
    sameKeyPath(live.keyPath, declared.keyPath) &&
    live.unique === (declared.unique ?? false)
  );
}

function schemaIsCurrent(db: IDBDatabase, stores: DatabaseStoreConfig[]): boolean {
  const declaredStores = new Set(stores.map((store) => store.name));
  if (Array.from(db.objectStoreNames).some((name) => !declaredStores.has(name))) {
    return false;
  }
  if (stores.some((store) => !db.objectStoreNames.contains(store.name))) return false;
  if (stores.length === 0) return true;

  const transaction = db.transaction(Array.from(declaredStores), "readonly");
  try {
    return stores.every((store) => {
      const objectStore = transaction.objectStore(store.name);
      if (!sameKeyPath(objectStore.keyPath, store.keyPath)) return false;

      const declared = store.indexes ?? [];
      const live = Array.from(objectStore.indexNames);
      if (live.length !== declared.length) return false;
      return declared.every(
        (index) =>
          objectStore.indexNames.contains(index.name) &&
          matchesDeclaration(objectStore.index(index.name), index),
      );
    });
  } finally {
    transaction.abort();
  }
}

export interface DatabaseWrite {
  store: string;
  put?: object;
  delete?: IDBValidKey;
}

export class IndexedDBDatabase {
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly config: DatabaseConfig) {}

  private syncStore(
    db: IDBDatabase,
    transaction: IDBTransaction,
    store: DatabaseStoreConfig,
  ): void {
    if (db.objectStoreNames.contains(store.name)) {
      if (!sameKeyPath(transaction.objectStore(store.name).keyPath, store.keyPath)) {
        db.deleteObjectStore(store.name);
      }
    }

    const objectStore = db.objectStoreNames.contains(store.name)
      ? transaction.objectStore(store.name)
      : db.createObjectStore(store.name, { keyPath: store.keyPath });

    const declared = store.indexes ?? [];
    for (const name of Array.from(objectStore.indexNames)) {
      const index = declared.find((candidate) => candidate.name === name);
      if (!index || !matchesDeclaration(objectStore.index(name), index)) {
        objectStore.deleteIndex(name);
      }
    }
    for (const index of declared) {
      if (objectStore.indexNames.contains(index.name)) continue;
      objectStore.createIndex(index.name, index.keyPath, {
        unique: index.unique || false,
      });
    }
  }

  private openAt(version?: number): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.config.name, version);

      request.onupgradeneeded = () => {
        const transaction = request.transaction;
        if (!transaction) throw new Error("Upgrade started without a transaction");
        const db = request.result;
        for (const name of Array.from(db.objectStoreNames)) {
          if (!this.config.stores.some((store) => store.name === name)) {
            db.deleteObjectStore(name);
          }
        }
        for (const store of this.config.stores) {
          this.syncStore(db, transaction, store);
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => {};
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db);
    if (this.openPromise) return this.openPromise;

    this.openPromise = (async () => {
      let db = await this.openAt();
      if (!schemaIsCurrent(db, this.config.stores)) {
        const next = db.version + 1;
        db.close();
        db = await this.openAt(next);
      }

      this.db = db;
      db.onclose = () => {
        this.db = null;
      };
      db.onversionchange = () => {
        db.close();
        this.db = null;
      };
      return db;
    })().finally(() => {
      this.openPromise = null;
    });

    return this.openPromise;
  }

  private async request<R>(
    storeName: string,
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<R>,
  ): Promise<R> {
    const db = await this.open();

    return new Promise((resolve, reject) => {
      const request = op(db.transaction([storeName], mode).objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async get<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
    return (
      ((await this.request<T>(storeName, "readonly", (store) => store.get(key))) as
        | T
        | undefined) ?? null
    );
  }

  async getAll<T>(storeName: string, query?: IDBKeyRange): Promise<T[]> {
    return (
      (await this.request<T[]>(storeName, "readonly", (store) => store.getAll(query))) ??
      []
    );
  }

  async getAllByIndex<T>(
    storeName: string,
    indexName: string,
    query?: IDBValidKey | IDBKeyRange,
  ): Promise<T[]> {
    return (
      (await this.request<T[]>(storeName, "readonly", (store) =>
        store.index(indexName).getAll(query),
      )) ?? []
    );
  }

  async getMany<T>(storeName: string, keys: IDBValidKey[]): Promise<Array<T | null>> {
    if (keys.length === 0) return [];
    const db = await this.open();

    return new Promise((resolve, reject) => {
      const transaction = db.transaction([storeName], "readonly");
      const store = transaction.objectStore(storeName);
      const results = new Array<T | null>(keys.length).fill(null);

      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve(results);

      keys.forEach((key, index) => {
        const request = store.get(key);
        request.onsuccess = () => {
          results[index] = (request.result as T | undefined) ?? null;
        };
      });
    });
  }

  async getManyByIndex<T>(
    storeName: string,
    indexName: string,
    keys: IDBValidKey[],
  ): Promise<T[][]> {
    if (keys.length === 0) return [];
    const db = await this.open();

    return new Promise((resolve, reject) => {
      const transaction = db.transaction([storeName], "readonly");
      const index = transaction.objectStore(storeName).index(indexName);
      const results: T[][] = keys.map(() => []);

      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve(results);

      keys.forEach((key, position) => {
        const request = index.getAll(key);
        request.onsuccess = () => {
          results[position] = (request.result as T[] | undefined) ?? [];
        };
      });
    });
  }

  async write(writes: DatabaseWrite[]): Promise<void> {
    if (writes.length === 0) return;
    const db = await this.open();
    const storeNames = [...new Set(writes.map((write) => write.store))];

    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeNames, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);

      for (const write of writes) {
        const store = transaction.objectStore(write.store);
        if (write.put !== undefined) store.put(write.put);
        else if (write.delete !== undefined) store.delete(write.delete);
      }
    });
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

export class IndexedDBStore<T extends object> {
  private db: IDBDatabase | null = null;
  private config: StoreConfig;
  private initPromise: Promise<void> | null = null;

  constructor(config: StoreConfig) {
    this.config = config;
  }

  async init(): Promise<void> {
    if (this.db) {
      if (this.db.objectStoreNames.contains(this.config.storeName)) {
        return;
      }
      this.db.close();
      this.db = null;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.doInit();
    return this.initPromise;
  }

  private createStore(db: IDBDatabase): void {
    const store = db.createObjectStore(this.config.storeName, {
      keyPath: this.config.keyPath,
    });
    if (this.config.indexes) {
      for (const index of this.config.indexes) {
        store.createIndex(index.name, index.keyPath, {
          unique: index.unique || false,
        });
      }
    }
  }

  private async doInit(): Promise<void> {
    return new Promise((resolve, reject) => {
      const detectRequest = indexedDB.open(this.config.dbName);

      detectRequest.onupgradeneeded = (event) => {
        this.createStore((event.target as IDBOpenDBRequest).result);
      };

      detectRequest.onsuccess = () => {
        const db = detectRequest.result;

        if (db.objectStoreNames.contains(this.config.storeName)) {
          this.db = db;
          this.initPromise = null;
          resolve();
          return;
        }

        const bumpVersion = db.version + 1;
        db.close();

        const upgradeRequest = indexedDB.open(this.config.dbName, bumpVersion);

        upgradeRequest.onupgradeneeded = (event) => {
          this.createStore((event.target as IDBOpenDBRequest).result);
        };

        upgradeRequest.onsuccess = () => {
          this.db = upgradeRequest.result;
          this.initPromise = null;
          resolve();
        };

        upgradeRequest.onerror = () => reject(upgradeRequest.error);
      };

      detectRequest.onerror = () => reject(detectRequest.error);
    });
  }

  private async openStore(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    await this.init();

    if (!this.db) throw new Error("Database not initialized");

    const transaction = this.db.transaction([this.config.storeName], mode);
    return transaction.objectStore(this.config.storeName);
  }

  private async request<R>(
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<R>,
  ): Promise<R> {
    const store = await this.openStore(mode);

    return new Promise((resolve, reject) => {
      const request = op(store);

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async get(key: IDBValidKey): Promise<T | null> {
    return (await this.request("readonly", (store) => store.get(key))) || null;
  }

  async put(value: T): Promise<void> {
    await this.request("readwrite", (store) => store.put(value));
  }

  async delete(key: IDBValidKey): Promise<void> {
    await this.request("readwrite", (store) => store.delete(key));
  }

  async getAll(): Promise<T[]> {
    return (await this.request("readonly", (store) => store.getAll())) || [];
  }

  async clear(): Promise<void> {
    await this.request("readwrite", (store) => store.clear());
  }

  async getByIndex(
    indexName: string,
    query?: IDBValidKey | IDBKeyRange,
    direction: IDBCursorDirection = "next",
    limit?: number,
  ): Promise<T[]> {
    const store = await this.openStore("readonly");

    return new Promise((resolve, reject) => {
      const index = store.index(indexName);

      const results: T[] = [];

      const request = index.openCursor(query || null, direction);

      request.onsuccess = () => {
        const cursor = request.result;

        if (cursor && (!limit || results.length < limit)) {
          results.push(cursor.value);
          cursor.continue();
        } else {
          resolve(results);
        }
      };

      request.onerror = () => reject(request.error);
    });
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
