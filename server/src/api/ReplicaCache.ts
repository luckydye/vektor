import type {
  CategoriesListResponse,
  Category,
  Comment,
  DocumentWithProperties,
  ExtensionInfo,
  ExtensionManifestError,
  Space,
} from "./ApiClient.ts";
import {
  ReplicaDb,
  type ReplicaOperation,
  type ReplicaRecord,
  type ReplicaWrite,
  replicaStores,
} from "./ReplicaDb.ts";

const ROOT_SPACE = "";

const collections = {
  spaces: "spaces",
  documents: "documents",
  categories: "categories",
  extensions: "extensions",
  categoryDocuments: (slug: string) => `documents:category:${slug}`,
  comments: (documentId: string) => `comments:${documentId}`,
} as const;

interface CollectionRecord extends ReplicaRecord {
  name: string;
  ids: string[];
  meta?: {
    hasHiddenCategories?: boolean;
    errors?: ExtensionManifestError[];
  };
}

interface SpaceRecord extends ReplicaRecord, Space {}

type DocumentFields = Omit<DocumentWithProperties, "content"> & {
  content?: string;
};

interface DocumentRecord extends ReplicaRecord, DocumentFields {}

interface CategoryRecord extends ReplicaRecord, Category {}
interface CommentRecord extends ReplicaRecord, Comment {}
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

  async readSpaces(): Promise<Space[] | undefined> {
    const [collection, records] = await Promise.all([
      this.collection(ROOT_SPACE, collections.spaces),
      this.db.getSpace<SpaceRecord>(replicaStores.space, ROOT_SPACE),
    ]);
    return inCollectionOrder(
      collection,
      records.map((record) => toEntity<Space>(record)),
    );
  }

  subscribeSpaces(callback: (spaces: Space[] | undefined) => void): () => void {
    return this.db.subscribe(
      [replicaStores.space, replicaStores.collection],
      ROOT_SPACE,
      () => this.readSpaces(),
      callback,
    );
  }

  async writeSpaces(spaces: Space[]): Promise<void> {
    await this.db.writeRemote([
      ...spaces.map((space) => this.spaceWrite(space)),
      this.collectionWrite(
        ROOT_SPACE,
        collections.spaces,
        spaces.map((space) => space.id),
      ),
    ]);
  }

  async writeSpace(space: Space): Promise<void> {
    await this.db.writeRemote(async () => [
      this.spaceWrite(space),
      ...(await this.appendToCollection(ROOT_SPACE, collections.spaces, space.id)),
    ]);
  }

  async patchSpace(
    spaceId: string,
    patch: Partial<Space>,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => {
      const record = await this.db.get<SpaceRecord>(replicaStores.space, [
        ROOT_SPACE,
        spaceId,
      ]);
      return record ? [{ store: replicaStores.space, put: { ...record, ...patch } }] : [];
    });
  }

  async removeSpace(spaceId: string): Promise<void> {
    await this.db.writeRemote(async () => [
      ...(await this.removeFromCollection(ROOT_SPACE, collections.spaces, spaceId)),
      { store: replicaStores.space, remove: [ROOT_SPACE, spaceId] },
      ...(await this.clearSpaceWrites(spaceId)),
    ]);
  }

  async readCategories(spaceId: string): Promise<CategoriesListResponse | undefined> {
    const [collection, records] = await Promise.all([
      this.collection(spaceId, collections.categories),
      this.db.getSpace<CategoryRecord>(replicaStores.category, spaceId),
    ]);
    const categories = inCollectionOrder(
      collection,
      records.map((record) => toEntity<Category>(record)),
    );
    if (!categories) return undefined;

    return {
      categories,
      hasHiddenCategories: collection?.meta?.hasHiddenCategories ?? false,
    };
  }

  subscribeCategories(
    spaceId: string,
    callback: (response: CategoriesListResponse | undefined) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.category, replicaStores.collection],
      spaceId,
      () => this.readCategories(spaceId),
      callback,
    );
  }

  async writeCategories(
    spaceId: string,
    response: CategoriesListResponse,
  ): Promise<void> {
    await this.db.writeRemote([
      ...response.categories.map((category) => ({
        store: replicaStores.category,
        put: { ...category, spaceId } satisfies CategoryRecord,
      })),
      this.collectionWrite(
        spaceId,
        collections.categories,
        response.categories.map((category) => category.id),
        { hasHiddenCategories: response.hasHiddenCategories },
      ),
    ]);
  }

  async writeCategory(spaceId: string, category: Category): Promise<void> {
    await this.db.writeRemote(async () => [
      { store: replicaStores.category, put: { ...category, spaceId } },
      ...(await this.appendToCollection(spaceId, collections.categories, category.id)),
    ]);
  }

  async patchCategory(
    spaceId: string,
    categoryId: string,
    patch: Partial<Category>,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => {
      const record = await this.db.get<CategoryRecord>(replicaStores.category, [
        spaceId,
        categoryId,
      ]);
      return record
        ? [{ store: replicaStores.category, put: { ...record, ...patch } }]
        : [];
    });
  }

  async removeCategory(spaceId: string, categoryId: string): Promise<void> {
    await this.db.writeRemote(async () => [
      ...(await this.removeFromCollection(spaceId, collections.categories, categoryId)),
      { store: replicaStores.category, remove: [spaceId, categoryId] },
    ]);
  }

  async removeCategoryOptimistic(
    spaceId: string,
    categoryId: string,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => [
      ...(await this.removeFromCollection(spaceId, collections.categories, categoryId)),
      { store: replicaStores.category, remove: [spaceId, categoryId] },
    ]);
  }

  async readDocuments(spaceId: string): Promise<DocumentWithProperties[] | undefined> {
    const collection = await this.collection(spaceId, collections.documents);
    if (!collection) return undefined;
    return await this.documentsInCollection(spaceId, collection);
  }

  subscribeDocuments(
    spaceId: string,
    callback: (documents: DocumentWithProperties[] | undefined) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.document, replicaStores.collection],
      spaceId,
      () => this.readDocuments(spaceId),
      callback,
    );
  }

  async readDocumentsByCategories(
    spaceId: string,
    categorySlugs: string[],
  ): Promise<Record<string, DocumentWithProperties[]> | undefined> {
    const slugs = [...new Set(categorySlugs)];
    const collectionRecords = await Promise.all(
      slugs.map((slug) => this.collection(spaceId, collections.categoryDocuments(slug))),
    );
    if (collectionRecords.some((collection) => collection === null)) return undefined;

    const ids = [
      ...new Set(collectionRecords.flatMap((collection) => collection?.ids ?? [])),
    ];
    const documentsById = await this.documentsById(spaceId, ids);

    const result: Record<string, DocumentWithProperties[]> = {};
    slugs.forEach((slug, index) => {
      result[slug] =
        inCollectionOrder(collectionRecords[index], [...documentsById.values()]) ?? [];
    });
    return result;
  }

  subscribeDocumentsByCategories(
    spaceId: string,
    categorySlugs: string[],
    callback: (
      documentsByCategory: Record<string, DocumentWithProperties[]> | undefined,
    ) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.document, replicaStores.collection],
      spaceId,
      () => this.readDocumentsByCategories(spaceId, categorySlugs),
      callback,
    );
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

  async writeDocumentList(
    spaceId: string,
    documents: DocumentWithProperties[],
  ): Promise<void> {
    await this.db.writeRemote(async () => {
      const writes = await this.documentWrites(spaceId, documents, { partial: true });
      writes.push(...(await this.pruneListedDocuments(spaceId, documents)));
      writes.push(
        this.collectionWrite(
          spaceId,
          collections.documents,
          documents.map((document) => document.id),
        ),
      );
      return writes;
    });
  }

  async writeDocumentsByCategory(
    spaceId: string,
    documentsByCategory: Record<string, DocumentWithProperties[]>,
    requestedSlugs: string[],
  ): Promise<void> {
    await this.db.writeRemote(async () => {
      const documents = Object.values(documentsByCategory).flat();
      const writes = await this.documentWrites(spaceId, documents, { partial: true });

      for (const slug of new Set(requestedSlugs)) {
        writes.push(
          this.collectionWrite(
            spaceId,
            collections.categoryDocuments(slug),
            (documentsByCategory[slug] ?? []).map((document) => document.id),
          ),
        );
      }
      return writes;
    });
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
    await this.db.writeRemote(async () => [
      ...(await this.documentWrites(spaceId, [document], { partial: false })),
      ...(await this.listDocumentWrites(spaceId, document)),
    ]);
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

  async readComments(
    spaceId: string,
    documentId: string,
  ): Promise<Comment[] | undefined> {
    const [collection, records] = await Promise.all([
      this.collection(spaceId, collections.comments(documentId)),
      this.db.getByIndex<CommentRecord>(replicaStores.comment, "by_resource", [
        spaceId,
        documentId,
      ]),
    ]);
    return inCollectionOrder(
      collection,
      records.map((record) => toEntity<Comment>(record)),
    );
  }

  subscribeComments(
    spaceId: string,
    documentId: string,
    callback: (comments: Comment[] | undefined) => void,
  ): () => void {
    return this.db.subscribe(
      [replicaStores.comment, replicaStores.collection],
      spaceId,
      () => this.readComments(spaceId, documentId),
      callback,
    );
  }

  async writeComments(
    spaceId: string,
    documentId: string,
    comments: Comment[],
  ): Promise<void> {
    await this.db.writeRemote(async () => {
      const stored = await this.db.getByIndex<CommentRecord>(
        replicaStores.comment,
        "by_resource",
        [spaceId, documentId],
      );
      const incoming = new Set(comments.map((comment) => comment.id));

      return [
        ...comments.map((comment) => ({
          store: replicaStores.comment,
          put: { ...comment, spaceId } satisfies CommentRecord,
        })),
        ...stored
          .filter((record) => !incoming.has(record.id))
          .map((record) => ({
            store: replicaStores.comment,
            remove: [spaceId, record.id],
          })),
        this.collectionWrite(
          spaceId,
          collections.comments(documentId),
          comments.map((comment) => comment.id),
        ),
      ];
    });
  }

  async addComment(
    spaceId: string,
    documentId: string,
    comment: Comment,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => [
      { store: replicaStores.comment, put: { ...comment, spaceId } },
      ...(await this.appendToCollection(
        spaceId,
        collections.comments(documentId),
        comment.id,
      )),
    ]);
  }

  async replaceComment(
    spaceId: string,
    documentId: string,
    temporaryId: string,
    comment: Comment,
  ): Promise<void> {
    await this.db.writeRemote(async () => {
      const name = collections.comments(documentId);
      const collection = await this.collection(spaceId, name);
      const ids = collection
        ? collection.ids.map((id) => (id === temporaryId ? comment.id : id))
        : [];

      return [
        { store: replicaStores.comment, remove: [spaceId, temporaryId] },
        { store: replicaStores.comment, put: { ...comment, spaceId } },
        ...(collection
          ? [
              {
                store: replicaStores.collection,
                put: {
                  ...collection,
                  ids: ids.includes(comment.id) ? ids : [...ids, comment.id],
                },
              },
            ]
          : []),
      ];
    });
  }

  async patchComments(
    spaceId: string,
    commentIds: string[],
    patch: Partial<Comment>,
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(async () => {
      const writes: ReplicaWrite[] = [];
      for (const commentId of commentIds) {
        const record = await this.db.get<CommentRecord>(replicaStores.comment, [
          spaceId,
          commentId,
        ]);
        if (record) {
          writes.push({ store: replicaStores.comment, put: { ...record, ...patch } });
        }
      }
      return writes;
    });
  }

  async removeComments(
    spaceId: string,
    documentId: string,
    commentIds: string[],
  ): Promise<void> {
    await this.db.writeRemote(
      async () => await this.commentRemovalWrites(spaceId, documentId, commentIds),
    );
  }

  async removeCommentsOptimistic(
    spaceId: string,
    documentId: string,
    commentIds: string[],
  ): Promise<ReplicaOperation | null> {
    return await this.db.writeOptimistic(
      async () => await this.commentRemovalWrites(spaceId, documentId, commentIds),
    );
  }

  private async commentRemovalWrites(
    spaceId: string,
    documentId: string,
    commentIds: string[],
  ): Promise<ReplicaWrite[]> {
    return [
      ...commentIds.map((commentId) => ({
        store: replicaStores.comment,
        remove: [spaceId, commentId],
      })),
      ...(await this.removeFromCollection(
        spaceId,
        collections.comments(documentId),
        ...commentIds,
      )),
    ];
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

  private spaceWrite(space: Space): ReplicaWrite {
    return { store: replicaStores.space, put: { ...space, spaceId: ROOT_SPACE } };
  }

  private toDocument(record: DocumentRecord): DocumentWithProperties {
    const fields = toEntity<DocumentFields>(record);
    return {
      ...fields,
      content: fields.content ?? "",
      properties: fields.properties ?? {},
    };
  }

  private async documentsById(
    spaceId: string,
    ids: string[],
  ): Promise<Map<string, DocumentWithProperties>> {
    if (ids.length === 0) return new Map();

    const keys = ids.map((id) => [spaceId, id]);
    const records = await this.db.getMany<DocumentRecord>(replicaStores.document, keys);

    const result = new Map<string, DocumentWithProperties>();
    records.forEach((record) => {
      if (record) result.set(record.id, this.toDocument(record));
    });
    return result;
  }

  private async documentsInCollection(
    spaceId: string,
    collection: CollectionRecord,
  ): Promise<DocumentWithProperties[] | undefined> {
    const documentsById = await this.documentsById(spaceId, collection.ids);
    return inCollectionOrder(collection, [...documentsById.values()]);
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

  private async listDocumentWrites(
    spaceId: string,
    document: DocumentWithProperties,
  ): Promise<ReplicaWrite[]> {
    if (document.archived) return [];

    const names: string[] = [collections.documents];
    if (document.type !== "record") {
      names.push(
        ...[document.properties?.category, document.properties?.collection]
          .flatMap((value) => (Array.isArray(value) ? value : value ? [value] : []))
          .map((slug) => collections.categoryDocuments(slug)),
      );
    }

    const writes: ReplicaWrite[] = [];
    for (const name of names) {
      writes.push(...(await this.appendToCollection(spaceId, name, document.id)));
    }
    return writes;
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
      {
        store: replicaStores.collection,
        remove: [spaceId, collections.comments(documentId)],
      },
    ];
  }

  private async pruneListedDocuments(
    spaceId: string,
    documents: DocumentWithProperties[],
  ): Promise<ReplicaWrite[]> {
    const listed = new Set(documents.map((document) => document.id));
    const stored = await this.db.getSpace<DocumentRecord>(
      replicaStores.document,
      spaceId,
    );
    const writes: ReplicaWrite[] = [];

    for (const record of stored) {
      if (listed.has(record.id) || record.content !== undefined) continue;
      writes.push(...(await this.documentRemovalWrites(spaceId, record.id)));
    }
    return writes;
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

  private async clearSpaceWrites(spaceId: string): Promise<ReplicaWrite[]> {
    const writes: ReplicaWrite[] = [];

    for (const store of [
      replicaStores.document,
      replicaStores.category,
      replicaStores.comment,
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
