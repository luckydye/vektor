export interface StoredFileInfo {
  key: string;
  size: number;
  updatedAt: Date;
}

export interface ListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

export interface StoredFileListing {
  files: StoredFileInfo[];
  cursor?: string;
}

export interface StoredFileStat {
  size: number;
  updatedAt: Date;
  etag: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

export type PutCondition = { ifMatch: string } | { ifNoneMatch: true };

export type ConditionalPutResult = { ok: true; etag: string } | { ok: false };

export interface StoredUpload {
  key: string;
  url: string;
  size: number;
}

export interface BlobStore {
  put(
    spaceId: string,
    key: string,
    buffer: Buffer,
    contentType?: string,
  ): Promise<string>;
  putConditional(
    spaceId: string,
    key: string,
    buffer: Buffer,
    condition: PutCondition,
    contentType?: string,
  ): Promise<ConditionalPutResult>;
  putHashed(
    spaceId: string,
    extension: string,
    body: ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<StoredUpload>;
  putStream(
    spaceId: string,
    key: string,
    body: ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<void>;
  read(spaceId: string, key: string): Promise<Buffer | null>;
  stat(spaceId: string, key: string): Promise<StoredFileStat | null>;
  readStream(
    spaceId: string,
    key: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | null>;
  delete(spaceId: string, key: string): Promise<void>;
  deleteAll(spaceId: string): Promise<void>;
  list(spaceId: string, options?: ListOptions): Promise<StoredFileListing>;
  url(spaceId: string, key: string): string;
  redirectUrl?(spaceId: string, key: string): Promise<string | null>;
}
