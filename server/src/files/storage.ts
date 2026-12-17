import { posix } from "node:path";

export interface StoredFileInfo {
  key: string;
  size: number;
  updatedAt: Date;
}

export interface ListOptions {
  prefix?: string;
  cursor?: string;
  startAfter?: string;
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

export function isSafeSpaceId(spaceId: string): boolean {
  return (
    spaceId.length > 0 && !spaceId.includes("/") && spaceId !== "." && spaceId !== ".."
  );
}

export function containedKey(spaceId: string, key: string): string | null {
  if (!isSafeSpaceId(spaceId)) return null;
  const root = `/${spaceId}`;
  const target = posix.resolve(root, key);
  return target.startsWith(`${root}/`) ? target.slice(1) : null;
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

export async function listAllFiles(
  storage: BlobStore,
  spaceId: string,
  options: Omit<ListOptions, "cursor"> = {},
): Promise<StoredFileInfo[]> {
  const files: StoredFileInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.list(spaceId, { ...options, cursor });
    files.push(...page.files);
    cursor = page.cursor;
  } while (cursor);
  return files;
}

export async function deletePrefix(
  storage: BlobStore,
  spaceId: string,
  prefix: string,
): Promise<number> {
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await storage.list(spaceId, { prefix, cursor });
    for (const file of page.files) await storage.delete(spaceId, file.key);
    removed += page.files.length;
    cursor = page.cursor;
  } while (cursor);
  return removed;
}
