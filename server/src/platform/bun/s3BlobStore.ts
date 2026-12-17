import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type BlobStore,
  type ByteRange,
  type ConditionalPutResult,
  containedKey,
  isSafeSpaceId,
  type ListOptions,
  type PutCondition,
  type StoredFileInfo,
  type StoredFileListing,
  type StoredFileStat,
  type StoredUpload,
} from "#files/storage.ts";

interface S3StorageOptions {
  bucket: string;
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  virtualHostedStyle?: boolean;
  prefix?: string;
  stagingDir: string;
}

const CONTENT_ADDRESSED_KEY = /^[0-9a-f]{2}\/[^/]+$/;

class S3BlobStore implements BlobStore {
  readonly client: Bun.S3Client;
  readonly prefix: string;

  constructor(readonly options: S3StorageOptions) {
    this.client = new Bun.S3Client({
      bucket: options.bucket,
      endpoint: options.endpoint,
      region: options.region,
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      sessionToken: options.sessionToken,
      virtualHostedStyle: options.virtualHostedStyle ?? false,
    });
    this.prefix = options.prefix ? `${options.prefix.replace(/\/+$/, "")}/` : "";
  }

  objectKey(spaceId: string, key: string): string | null {
    const contained = containedKey(spaceId, key);
    return contained ? `${this.prefix}${contained}` : null;
  }

  url(spaceId: string, key: string): string {
    return `/api/v1/spaces/${spaceId}/uploads/${key}`;
  }

  async put(
    spaceId: string,
    key: string,
    buffer: Buffer,
    contentType?: string,
  ): Promise<string> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) throw new Error(`Refusing to write outside the space: ${key}`);
    await this.client.file(objectKey).write(buffer, { type: contentType });
    return this.url(spaceId, key);
  }

  async putConditional(
    spaceId: string,
    key: string,
    buffer: Buffer,
    condition: PutCondition,
    contentType?: string,
  ): Promise<ConditionalPutResult> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) throw new Error(`Refusing to write outside the space: ${key}`);

    const headers: Record<string, string> =
      "ifMatch" in condition
        ? { "If-Match": condition.ifMatch }
        : { "If-None-Match": "*" };
    if (contentType) headers["Content-Type"] = contentType;

    const url = this.client.presign(objectKey, {
      method: "PUT",
      expiresIn: 60,
      type: contentType,
    });
    const response = await fetch(url, {
      method: "PUT",
      headers,
      body: new Uint8Array(buffer),
    });

    if (response.status === 412 || response.status === 404) return { ok: false };
    if (!response.ok) {
      throw new Error(
        `Conditional write failed with ${response.status}: ${await response.text()}`,
      );
    }

    const etag = response.headers.get("etag");
    if (etag) return { ok: true, etag };
    const written = await this.stat(spaceId, key);
    return written ? { ok: true, etag: written.etag } : { ok: false };
  }

  async putHashed(
    spaceId: string,
    extension: string,
    body: ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<StoredUpload> {
    const stagingPath = join(this.options.stagingDir, randomUUID());
    await mkdir(dirname(stagingPath), { recursive: true });

    const hash = createHash("sha256");
    let size = 0;
    try {
      const handle = await open(stagingPath, "w");
      try {
        for await (const chunk of body) {
          hash.update(chunk);
          size += chunk.byteLength;
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }

      const digest = hash.digest("hex");
      const key = `${digest.slice(0, 2)}/${digest}.${extension}`;
      const objectKey = this.objectKey(spaceId, key);
      if (!objectKey) throw new Error(`Refusing to write outside the space: ${key}`);
      await this.client.file(objectKey).write(Bun.file(stagingPath), {
        type: contentType,
      });
      return { key, url: this.url(spaceId, key), size };
    } finally {
      await rm(stagingPath, { force: true }).catch(() => {});
    }
  }

  async putStream(
    spaceId: string,
    key: string,
    body: ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<void> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) throw new Error(`Refusing to write outside the space: ${key}`);
    const stagingPath = join(this.options.stagingDir, randomUUID());
    await mkdir(dirname(stagingPath), { recursive: true });
    try {
      const handle = await open(stagingPath, "w");
      try {
        for await (const chunk of body) await handle.write(chunk);
      } finally {
        await handle.close();
      }
      await this.client.file(objectKey).write(Bun.file(stagingPath), {
        type: contentType,
      });
    } finally {
      await rm(stagingPath, { force: true }).catch(() => {});
    }
  }

  async read(spaceId: string, key: string): Promise<Buffer | null> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) return null;
    try {
      return Buffer.from(await this.client.file(objectKey).arrayBuffer());
    } catch {
      return null;
    }
  }

  async stat(spaceId: string, key: string): Promise<StoredFileStat | null> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) return null;
    try {
      const info = await this.client.file(objectKey).stat();
      return { size: info.size, updatedAt: info.lastModified, etag: info.etag };
    } catch {
      return null;
    }
  }

  async readStream(
    spaceId: string,
    key: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | null> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) return null;
    if (!(await this.stat(spaceId, key))) return null;
    const file = this.client.file(objectKey);
    return (range ? file.slice(range.start, range.end + 1) : file).stream();
  }

  async delete(spaceId: string, key: string): Promise<void> {
    const objectKey = this.objectKey(spaceId, key);
    if (!objectKey) return;
    await this.client
      .file(objectKey)
      .delete()
      .catch(() => {});
  }

  async deleteAll(spaceId: string): Promise<void> {
    if (!isSafeSpaceId(spaceId)) return;
    const prefix = `${this.prefix}${spaceId}/`;
    const failed: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.list({ prefix, continuationToken: cursor });
      await Promise.all(
        (page.contents ?? []).map(async (object) => {
          try {
            await this.client.file(object.key).delete();
          } catch {
            failed.push(object.key);
          }
        }),
      );
      cursor = page.isTruncated ? (page.nextContinuationToken ?? undefined) : undefined;
    } while (cursor);

    if (failed.length > 0) {
      const listed = failed.slice(0, 5).join(", ");
      throw new Error(
        `Could not delete ${failed.length} object(s) under ${prefix}: ${listed}${
          failed.length > 5 ? ", …" : ""
        }`,
      );
    }
  }

  async list(spaceId: string, options: ListOptions = {}): Promise<StoredFileListing> {
    if (!isSafeSpaceId(spaceId)) return { files: [] };
    const base = `${this.prefix}${spaceId}/`;
    const prefix = options.prefix === undefined ? base : `${base}${options.prefix}`;

    const page = await this.client.list({
      prefix,
      continuationToken: options.cursor,
      startAfter:
        options.startAfter === undefined ? undefined : `${base}${options.startAfter}`,
      maxKeys: options.limit,
    });

    const files: StoredFileInfo[] = [];
    for (const object of page.contents ?? []) {
      const key = object.key.slice(base.length);
      if (options.prefix === undefined && !CONTENT_ADDRESSED_KEY.test(key)) continue;
      files.push({
        key,
        size: object.size ?? 0,
        updatedAt: object.lastModified ? new Date(object.lastModified) : new Date(0),
      });
    }

    return page.isTruncated && page.nextContinuationToken
      ? { files, cursor: page.nextContinuationToken }
      : { files };
  }
}

export function createS3BlobStore(options: S3StorageOptions): BlobStore {
  return new S3BlobStore(options);
}
