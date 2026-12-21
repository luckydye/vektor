import { corePlatform } from "#core/client.ts";
import { bodyToStream, withBodySource } from "#core/streams.ts";
import type {
  BlobStore,
  ByteRange,
  ConditionalPutResult,
  ListOptions,
  PutCondition,
  StoredFileListing,
  StoredFileStat,
  StoredUpload,
} from "#files/storage.ts";
import type { JobCacheStore } from "#platform/platform.ts";

function uploadUrl(spaceId: string, key: string): string {
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}/uploads/${encodedKey}`;
}

export function createCoreBlobStore(store: "blobs" | "transforms"): BlobStore {
  return {
    async put(spaceId: string, key: string, buffer: Buffer): Promise<string> {
      const platform = await corePlatform();
      await platform.blobPut(store, spaceId, key, buffer);
      return uploadUrl(spaceId, key);
    },

    async putConditional(
      spaceId: string,
      key: string,
      buffer: Buffer,
      condition: PutCondition,
    ): Promise<ConditionalPutResult> {
      const platform = await corePlatform();
      const ifMatch = "ifMatch" in condition ? condition.ifMatch : undefined;
      const etag = await platform.blobPutConditional(
        store,
        spaceId,
        key,
        buffer,
        ifMatch,
      );
      return etag === null ? { ok: false } : { ok: true, etag };
    },

    async putHashed(
      spaceId: string,
      extension: string,
      body: ReadableStream<Uint8Array>,
    ): Promise<StoredUpload> {
      const platform = await corePlatform();
      const raw = await withBodySource(body, (source) =>
        platform.blobPutHashed(store, spaceId, extension, source),
      );
      const stored = JSON.parse(raw) as Omit<StoredUpload, "url">;
      return { ...stored, url: uploadUrl(spaceId, stored.key) };
    },

    async putStream(
      spaceId: string,
      key: string,
      body: ReadableStream<Uint8Array>,
    ): Promise<void> {
      const platform = await corePlatform();
      await withBodySource(body, (source) =>
        platform.blobPutStream(store, spaceId, key, source),
      );
    },

    async read(spaceId: string, key: string): Promise<Buffer | null> {
      const platform = await corePlatform();
      return platform.blobRead(store, spaceId, key);
    },

    async stat(spaceId: string, key: string): Promise<StoredFileStat | null> {
      const platform = await corePlatform();
      const raw = await platform.blobStat(store, spaceId, key);
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as {
        size: number;
        updatedAt: number;
        etag: string;
      };
      return {
        size: parsed.size,
        updatedAt: new Date(parsed.updatedAt),
        etag: parsed.etag,
      };
    },

    async readStream(
      spaceId: string,
      key: string,
      range?: ByteRange,
    ): Promise<ReadableStream<Uint8Array> | null> {
      const platform = await corePlatform();
      const body = await platform.blobReadStream(
        store,
        spaceId,
        key,
        range?.start,
        range?.end,
      );
      return body === null ? null : bodyToStream(body);
    },

    async delete(spaceId: string, key: string): Promise<void> {
      const platform = await corePlatform();
      await platform.blobDelete(store, spaceId, key);
    },

    async deleteAll(spaceId: string): Promise<void> {
      const platform = await corePlatform();
      await platform.blobDeleteAll(store, spaceId);
    },

    async list(spaceId: string, options: ListOptions = {}): Promise<StoredFileListing> {
      const platform = await corePlatform();
      const raw = await platform.blobList(
        store,
        spaceId,
        options.prefix,
        options.cursor,
        options.limit,
      );
      const parsed = JSON.parse(raw) as {
        files: Array<{ key: string; size: number; updatedAt: number }>;
        cursor?: string | null;
      };
      return {
        files: parsed.files.map((f) => ({
          key: f.key,
          size: f.size,
          updatedAt: new Date(f.updatedAt),
        })),
        cursor: parsed.cursor ?? undefined,
      };
    },

    url(spaceId: string, key: string): string {
      return uploadUrl(spaceId, key);
    },

    async redirectUrl(spaceId: string, key: string): Promise<string | null> {
      const platform = await corePlatform();
      return platform.blobRedirectUrl(store, spaceId, key);
    },
  };
}

export function createCoreJobCacheStore(): JobCacheStore {
  return {
    async read(scope: string, key: string): Promise<Buffer | null> {
      const platform = await corePlatform();
      return platform.jobCacheRead(scope, key);
    },
    async write(scope: string, key: string, entry: Buffer): Promise<void> {
      const platform = await corePlatform();
      await platform.jobCacheWrite(scope, key, entry);
    },
    async delete(scope: string, key: string): Promise<void> {
      const platform = await corePlatform();
      await platform.jobCacheDelete(scope, key);
    },
  };
}
