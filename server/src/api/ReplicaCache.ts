import type {
  DocumentWithProperties,
  ExtensionInfo,
  ExtensionManifestError,
} from "./ApiClient.ts";
import {
  ReplicaDb,
  type ReplicaOperation,
  type ReplicaRecord,
  type ReplicaWrite,
  replicaStores,
} from "./ReplicaDb.ts";

const collections = {
  extensions: "extensions",
} as const;

interface CollectionRecord extends ReplicaRecord {
  name: string;
  ids: string[];
  meta?: {
    errors?: ExtensionManifestError[];
  };
}

type DocumentFields = Omit<DocumentWithProperties, "content"> & {
  content?: string;
};

interface DocumentRecord extends ReplicaRecord, DocumentFields {}

interface ExtensionRecord extends ReplicaRecord, ExtensionInfo {}

function toEntity<T>(record: ReplicaRecord): T {
  const { spaceId: _spaceId, operationId: _operationId, ...entity } = record;
  return entity as T;
}

function byId<T extends { id: string }>(records: T[]): Map<string, T> {
  return new Map(records.map((record) => [record.id, record]));
}

function inCollectionOrder<T extends { id: string }>(
  collection: CollectionRecord | null,
  records: T[],
): T[] | undefined {
  if (!collection) return undefined;
  const lookup = byId(records);
  return collection.ids
    .map((id) => lookup.get(id))
    .filter((record): record is T => record !== undefined);
}

export class ReplicaCache {
  private readonly db = new ReplicaDb();

  setScope(scope: string | null | undefined): void {
    this.db.setScope(scope);
  }

  async readDocument(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<DocumentWithProperties | undefined> {
    const record = await this.documentRecord(spaceId, documentIdOrSlug);
    if (!record || record.content === undefined) return undefined;

    return this.toDocument(record);
  }

  subscribeDocument(
    spaceId: string,
    documentIdOrSlug: string,
    callback: (document: DocumentWithProperties | undefined) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.document],
      spaceId,
      () => this.readDocument(spaceId, documentIdOrSlug),
      callback,
    );
  }

  async writeDocuments(
    spaceId: string,
    documents: DocumentWithProperties[],
  ): Promise<void> {
    await this.db.writeRemote(
      async () => await this.documentWrites(spaceId, documents, { partial: true }),
    );
  }

  async writeDocument(spaceId: string, document: DocumentWithProperties): Promise<void> {
    await this.db.writeRemote(
      async () => await this.documentWrites(spaceId, [document], { partial: false }),
    );
  }

  async patchDocument(
    spaceId: string,
    documentIdOrSlug: string,
    patch: {
      document?:
        | Partial<DocumentFields>
        | ((current: DocumentFields) => Partial<DocumentFields>);
      properties?: Record<string, string | string[] | null>;
    },
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => {
      const record = await this.documentRecord(spaceId, documentIdOrSlug);
      if (!record) return [];

      const fields =
        typeof patch.document === "function"
          ? patch.document(toEntity<DocumentFields>(record))
          : patch.document;

      const properties = { ...(record.properties ?? {}) };
      for (const [key, value] of Object.entries(patch.properties ?? {})) {
        if (value === null) delete properties[key];
        else properties[key] = value;
      }

      return [
        { store: replicaStores.document, put: { ...record, ...fields, properties } },
      ];
    });
  }

  async archiveDocument(spaceId: string, documentId: string): Promise<void> {
    await this.db.writeRemote(async () => await this.archiveWrites(spaceId, documentId));
  }

  async archiveDocumentOptimistic(
    spaceId: string,
    documentId: string,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(
      async () => await this.archiveWrites(spaceId, documentId),
    );
  }

  async removeDocument(spaceId: string, documentId: string): Promise<void> {
    await this.db.writeRemote(
      async () => await this.documentRemovalWrites(spaceId, documentId),
    );
  }

  async removeDocumentOptimistic(
    spaceId: string,
    documentId: string,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(
      async () => await this.documentRemovalWrites(spaceId, documentId),
    );
  }

  async readExtensions(
    spaceId: string,
  ): Promise<
    { extensions: ExtensionInfo[]; errors: ExtensionManifestError[] } | undefined
  > {
    const [collection, records] = await Promise.all([
      this.collection(spaceId, collections.extensions),
      this.db.getSpace<ExtensionRecord>(replicaStores.extension, spaceId),
    ]);
    const extensions = inCollectionOrder(
      collection,
      records.map((record) => toEntity<ExtensionInfo>(record)),
    );
    if (!extensions) return undefined;

    return { extensions, errors: collection?.meta?.errors ?? [] };
  }

  subscribeExtensions(
    spaceId: string,
    callback: (
      response:
        | { extensions: ExtensionInfo[]; errors: ExtensionManifestError[] }
        | undefined,
    ) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.extension, replicaStores.collection],
      spaceId,
      () => this.readExtensions(spaceId),
      callback,
    );
  }

  async writeExtensions(
    spaceId: string,
    response: { extensions: ExtensionInfo[]; errors: ExtensionManifestError[] },
  ): Promise<void> {
    await this.db.writeRemote([
      ...response.extensions.map((extension) => ({
        store: replicaStores.extension,
        put: { ...extension, spaceId } satisfies ExtensionRecord,
      })),
      this.collectionWrite(
        spaceId,
        collections.extensions,
        response.extensions.map((extension) => extension.id),
        { errors: response.errors },
      ),
    ]);
  }

  async writeExtension(spaceId: string, extension: ExtensionInfo): Promise<void> {
    await this.db.writeRemote(async () => [
      { store: replicaStores.extension, put: { ...extension, spaceId } },
      ...(await this.appendToCollection(spaceId, collections.extensions, extension.id)),
    ]);
  }

  async removeExtension(spaceId: string, extensionId: string): Promise<void> {
    await this.db.writeRemote(async () => [
      ...(await this.removeFromCollection(spaceId, collections.extensions, extensionId)),
      { store: replicaStores.extension, remove: [spaceId, extensionId] },
    ]);
  }

  async rollback(operation: ReplicaOperation | null): Promise<void> {
    await this.db.rollback(operation);
  }

  private toDocument(record: DocumentRecord): DocumentWithProperties {
    const fields = toEntity<DocumentFields>(record);
    return {
      ...fields,
      content: fields.content ?? "",
      properties: fields.properties ?? {},
    };
  }

  private async documentRecord(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<DocumentRecord | null> {
    const byIdRecord = await this.db.get<DocumentRecord>(replicaStores.document, [
      spaceId,
      documentIdOrSlug,
    ]);
    if (byIdRecord) return byIdRecord;

    const [bySlug] = await this.db.getByIndex<DocumentRecord>(
      replicaStores.document,
      "by_slug",
      [spaceId, documentIdOrSlug],
    );
    return bySlug ?? null;
  }

  private async documentWrites(
    spaceId: string,
    documents: DocumentWithProperties[],
    options: { partial: boolean },
  ): Promise<ReplicaWrite[]> {
    if (documents.length === 0) return [];

    const keys = documents.map((document) => [spaceId, document.id]);
    const storedRecords = await this.db.getMany<DocumentRecord>(
      replicaStores.document,
      keys,
    );

    return documents.map((document, index) => {
      const { properties, ...fields } = document;
      const next: Record<string, unknown> = {
        ...fields,
        spaceId,
        properties: properties ?? {},
      };
      if (options.partial) delete next.content;
      for (const [key, value] of Object.entries(next)) {
        if (value === undefined) delete next[key];
      }

      return {
        store: replicaStores.document,
        put: { ...storedRecords[index], ...next } as DocumentRecord,
      };
    });
  }

  private async archiveWrites(
    spaceId: string,
    documentId: string,
  ): Promise<ReplicaWrite[]> {
    const record = await this.documentRecord(spaceId, documentId);
    return [
      ...(record
        ? [
            {
              store: replicaStores.document,
              put: { ...record, archived: true } satisfies DocumentRecord,
            },
          ]
        : []),
      ...(await this.unlistEverywhere(spaceId, documentId)),
    ];
  }

  private async documentRemovalWrites(
    spaceId: string,
    documentId: string,
  ): Promise<ReplicaWrite[]> {
    return [
      { store: replicaStores.document, remove: [spaceId, documentId] },
      ...(await this.unlistEverywhere(spaceId, documentId)),
    ];
  }

  private async collection(
    spaceId: string,
    name: string,
  ): Promise<CollectionRecord | null> {
    return await this.db.get<CollectionRecord>(replicaStores.collection, [spaceId, name]);
  }

  private collectionWrite(
    spaceId: string,
    name: string,
    ids: string[],
    meta?: CollectionRecord["meta"],
  ): ReplicaWrite {
    return {
      store: replicaStores.collection,
      put: { spaceId, name, ids, ...(meta ? { meta } : {}) },
    };
  }

  private async appendToCollection(
    spaceId: string,
    name: string,
    id: string,
  ): Promise<ReplicaWrite[]> {
    const collection = await this.collection(spaceId, name);
    if (!collection || collection.ids.includes(id)) return [];
    return [
      {
        store: replicaStores.collection,
        put: { ...collection, ids: [...collection.ids, id] },
      },
    ];
  }

  private async removeFromCollection(
    spaceId: string,
    name: string,
    ...ids: string[]
  ): Promise<ReplicaWrite[]> {
    const collection = await this.collection(spaceId, name);
    if (!collection) return [];

    const remaining = collection.ids.filter((candidate) => !ids.includes(candidate));
    if (remaining.length === collection.ids.length) return [];
    return [{ store: replicaStores.collection, put: { ...collection, ids: remaining } }];
  }

  private async unlistEverywhere(spaceId: string, id: string): Promise<ReplicaWrite[]> {
    const records = await this.db.getSpace<CollectionRecord>(
      replicaStores.collection,
      spaceId,
    );

    return records
      .filter((collection) => collection.ids.includes(id))
      .map((collection) => ({
        store: replicaStores.collection,
        put: {
          ...collection,
          ids: collection.ids.filter((candidate) => candidate !== id),
        },
      }));
  }

  async clearSpaceData(spaceId: string): Promise<void> {
    await this.db.writeRemote(async () => await this.clearSpaceWrites(spaceId));
  }

  private async clearSpaceWrites(spaceId: string): Promise<ReplicaWrite[]> {
    const writes: ReplicaWrite[] = [];

    for (const store of [
      replicaStores.document,
      replicaStores.extension,
      replicaStores.collection,
    ] as const) {
      for (const record of await this.db.getSpace(store, spaceId)) {
        const identifier =
          (record as { id?: string; name?: string }).id ??
          (record as { name?: string }).name;
        if (identifier !== undefined)
          writes.push({ store, remove: [spaceId, identifier] });
      }
    }
    return writes;
  }
}
