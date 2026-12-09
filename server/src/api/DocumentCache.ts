import type { DocumentWithProperties } from "./ApiClient.ts";
import {
  ObjectDb,
  type ObjectOperation,
  type ObjectWrite,
  type StoredObject,
} from "./ObjectDb.ts";

type DocumentFields = Omit<DocumentWithProperties, "content"> & {
  content?: string;
};

interface DocumentRecord extends StoredObject, DocumentFields {}

function toFields(record: DocumentRecord): DocumentFields {
  const { spaceId: _spaceId, operationId: _operationId, ...fields } = record;
  return fields as DocumentFields;
}

function toDocument(record: DocumentRecord): DocumentWithProperties {
  const fields = toFields(record);
  return {
    ...fields,
    content: fields.content ?? "",
    properties: fields.properties ?? {},
  };
}

export class DocumentCache {
  private readonly db = new ObjectDb();

  setScope(scope: string | null | undefined): void {
    this.db.setScope(scope);
  }

  async readDocument(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<DocumentWithProperties | undefined> {
    const record = await this.documentRecord(spaceId, documentIdOrSlug);
    if (!record || record.content === undefined) return undefined;
    return toDocument(record);
  }

  subscribeDocument(
    spaceId: string,
    documentIdOrSlug: string,
    callback: (document: DocumentWithProperties | undefined) => void,
  ): () => void {
    return this.db.subscribe(
      spaceId,
      () => this.readDocument(spaceId, documentIdOrSlug),
      callback,
    );
  }

  async writeDocument(spaceId: string, document: DocumentWithProperties): Promise<void> {
    await this.db.writeRemote([this.documentWrite(spaceId, document)]);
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
  ): Promise<ObjectOperation | null> {
    return await this.db.writeOptimistic(async () => {
      const record = await this.documentRecord(spaceId, documentIdOrSlug);
      if (!record) return [];

      const fields =
        typeof patch.document === "function"
          ? patch.document(toFields(record))
          : patch.document;

      const properties = { ...(record.properties ?? {}) };
      for (const [key, value] of Object.entries(patch.properties ?? {})) {
        if (value === null) delete properties[key];
        else properties[key] = value;
      }

      return [{ put: { ...record, ...fields, properties } satisfies DocumentRecord }];
    });
  }

  async archiveDocument(spaceId: string, documentId: string): Promise<void> {
    await this.db.writeRemote(async () => await this.archiveWrites(spaceId, documentId));
  }

  async archiveDocumentOptimistic(
    spaceId: string,
    documentId: string,
  ): Promise<ObjectOperation | null> {
    return await this.db.writeOptimistic(
      async () => await this.archiveWrites(spaceId, documentId),
    );
  }

  async removeDocument(spaceId: string, documentIdOrSlug: string): Promise<void> {
    await this.db.writeRemote(
      async () => await this.removalWrites(spaceId, documentIdOrSlug),
    );
  }

  async removeDocumentOptimistic(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<ObjectOperation | null> {
    return await this.db.writeOptimistic(
      async () => await this.removalWrites(spaceId, documentIdOrSlug),
    );
  }

  async rollback(operation: ObjectOperation | null): Promise<void> {
    await this.db.rollback(operation);
  }

  async clearSpaceData(spaceId: string): Promise<void> {
    await this.db.writeRemote(async () => {
      const records = await this.db.getSpace<DocumentRecord>(spaceId);
      return records.map((record) => ({ remove: [spaceId, record.id] }));
    });
  }

  private documentWrite(spaceId: string, document: DocumentWithProperties): ObjectWrite {
    const { properties, ...fields } = document;
    const record: Record<string, unknown> = {
      ...fields,
      spaceId,
      properties: properties ?? {},
    };
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined) delete record[key];
    }
    return { put: record as DocumentRecord };
  }

  private async archiveWrites(
    spaceId: string,
    documentId: string,
  ): Promise<ObjectWrite[]> {
    const record = await this.documentRecord(spaceId, documentId);
    return record
      ? [{ put: { ...record, archived: true } satisfies DocumentRecord }]
      : [];
  }

  private async removalWrites(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<ObjectWrite[]> {
    const record = await this.documentRecord(spaceId, documentIdOrSlug);
    return record ? [{ remove: [spaceId, record.id] }] : [];
  }

  private async documentRecord(
    spaceId: string,
    documentIdOrSlug: string,
  ): Promise<DocumentRecord | null> {
    const byId = await this.db.get<DocumentRecord>([spaceId, documentIdOrSlug]);
    if (byId) return byId;
    return await this.db.getBySlug<DocumentRecord>(spaceId, documentIdOrSlug);
  }
}
