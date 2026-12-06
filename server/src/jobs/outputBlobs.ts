import { randomBytes } from "node:crypto";
import { MIME_TYPES } from "#files/fileTypes.ts";
import type { Platform } from "#platform/platform.ts";
import { JobCache } from "./runtime/jobCache.ts";

function blobCache(platform: Platform): JobCache {
  return new JobCache(platform.jobCache, {
    kind: "internal",
    name: "job-output-blobs",
  });
}

const BLOB_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_BLOB_BYTES = 64 * 1024 * 1024;

const EXTENSION_BY_MIME_TYPE = new Map(
  Object.entries(MIME_TYPES).map(([extension, mimeType]) => [mimeType, extension]),
);

export interface BlobMeta {
  spaceId: string;
  mimeType: string;
  name: string | null;
  size: number;
}

export interface StoredBlob extends BlobMeta {
  bytes: Buffer;
  extension: string | undefined;
}

function metaKey(id: string): string {
  return `${id}.meta`;
}

export function blobUrl(spaceId: string, id: string): string {
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}/jobs/blobs/${id}`;
}

export async function putBlob(
  platform: Platform,
  spaceId: string,
  bytes: Buffer,
  mimeType: string,
  name: string | null,
): Promise<{ id: string; size: number }> {
  if (bytes.byteLength > MAX_BLOB_BYTES) {
    throw new Error(
      `blob output is ${bytes.byteLength} bytes, over the ${MAX_BLOB_BYTES} byte limit`,
    );
  }
  const id = randomBytes(16).toString("hex");
  const meta: BlobMeta = {
    spaceId,
    mimeType: mimeType || "application/octet-stream",
    name,
    size: bytes.byteLength,
  };
  const store = blobCache(platform);
  await store.writeBytes(id, bytes, BLOB_TTL_MS);
  await store.writeJson(metaKey(id), meta, BLOB_TTL_MS);
  return { id, size: bytes.byteLength };
}

export async function readBlob(
  platform: Platform,
  spaceId: string,
  id: string,
): Promise<StoredBlob | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const store = blobCache(platform);
  const meta = await store.readJson<BlobMeta>(metaKey(id));
  if (!meta || meta.spaceId !== spaceId) return null;
  const bytes = await store.readBytes(id);
  if (!bytes) return null;
  return { ...meta, bytes, extension: EXTENSION_BY_MIME_TYPE.get(meta.mimeType) };
}

function asBytes(value: unknown): Buffer | null {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "object" && value !== null) {
    const envelope = (value as Record<string, unknown>).__bytes;
    if (typeof envelope === "string") return Buffer.from(envelope, "base64");
  }
  return null;
}

export async function persistOutputBlobs(
  platform: Platform,
  spaceId: string,
  outputs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const persisted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    const record =
      typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)
        : null;
    if (record?.type !== "blob") {
      persisted[key] = value;
      continue;
    }
    const bytes = asBytes(record.bytes ?? record.value);
    if (!bytes) {
      throw new Error(`output "${key}" is a blob without bytes`);
    }
    const name = typeof record.name === "string" ? record.name : null;
    const { id, size } = await putBlob(
      platform,
      spaceId,
      bytes,
      typeof record.mimeType === "string" ? record.mimeType : "application/octet-stream",
      name,
    );
    persisted[key] = {
      type: "blob",
      url: blobUrl(spaceId, id),
      mimeType:
        typeof record.mimeType === "string"
          ? record.mimeType
          : "application/octet-stream",
      size,
      ...(name ? { name } : {}),
    };
  }
  return persisted;
}
