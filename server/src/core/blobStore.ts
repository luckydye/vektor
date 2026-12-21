import { corePlatform } from "#core/client.ts";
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

async function streamToBuffer(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function bufferToStream(data: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (data.byteLength > 0) controller.enqueue(new Uint8Array(data));
      controller.close();
    },
  });
}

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
      return platform.blobPut(store, spaceId, key, buffer);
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
      const buffer = await streamToBuffer(body);
      const raw = await platform.blobPutHashed(store, spaceId, extension, buffer);
      return JSON.parse(raw) as StoredUpload;
    },

    async putStream(
      spaceId: string,
      key: string,
      body: ReadableStream<Uint8Array>,
    ): Promise<void> {
      const platform = await corePlatform();
      const buffer = await streamToBuffer(body);
      await platform.blobPut(store, spaceId, key, buffer);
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
      const data = range
        ? await platform.blobReadRange(store, spaceId, key, range.start, range.end)
        : await platform.blobRead(store, spaceId, key);
      return data === null ? null : bufferToStream(data);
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
