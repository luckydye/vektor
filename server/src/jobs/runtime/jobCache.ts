import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { corePlatform } from "#core/client.ts";
import { checkPayloadSize } from "#jobs/runtime/portable.ts";

const BYTES_KEY = "__bytes";

const MIN_COMPRESSION_RATIO = 0.95;

const MIN_COMPRESSIBLE_BYTES = 1024;

const COMPRESSED_MAGIC: ReadonlyArray<readonly number[]> = [
  [0x1f, 0x8b],
  [0x78, 0x01],
  [0x78, 0x9c],
  [0x78, 0xda],
  [0x89, 0x50, 0x4e, 0x47],
  [0xff, 0xd8, 0xff],
  [0x47, 0x49, 0x46, 0x38],
  [0x52, 0x49, 0x46, 0x46],
  [0x50, 0x4b, 0x03, 0x04],
];

interface EntryHeader {
  expiresAt: number | null;
  kind: "b" | "j";
  gzip: boolean;
}

function isBytesEnvelope(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)[BYTES_KEY] === "string"
  );
}

function looksCompressed(payload: Buffer): boolean {
  return COMPRESSED_MAGIC.some((magic) =>
    magic.every((byte, at) => payload[at] === byte),
  );
}

export function entryExpiry(head: Buffer): number | null {
  return parseHeader(head)?.header.expiresAt ?? null;
}

function parseHeader(file: Buffer): { header: EntryHeader; payload: Buffer } | null {
  const split = file.indexOf(0x0a);
  if (split < 0) return null;
  try {
    return {
      header: JSON.parse(file.subarray(0, split).toString("utf8")) as EntryHeader,
      payload: file.subarray(split + 1),
    };
  } catch {
    return null;
  }
}

type JobCacheScope =
  | { kind: "job"; spaceId: string; jobId: string }
  | { kind: "internal"; name: string };

export class JobCache {
  readonly scope: string;

  constructor(scope: JobCacheScope) {
    const parts =
      scope.kind === "job"
        ? [scope.kind, scope.spaceId, scope.jobId]
        : [scope.kind, scope.name];
    this.scope = createHash("sha256")
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 16);
  }

  name(key: string): string {
    return createHash("sha256").update(String(key)).digest("hex");
  }

  async read(
    key: string,
  ): Promise<{ payload: Buffer; kind: EntryHeader["kind"] } | null> {
    const file = await (await corePlatform()).jobCacheRead(this.scope, this.name(key));
    if (!file) return null;

    const parsed = parseHeader(file);
    if (!parsed) {
      await this.delete(key);
      return null;
    }

    const { header } = parsed;
    if (header.expiresAt !== null && header.expiresAt <= Date.now()) {
      await this.delete(key);
      return null;
    }

    let payload = parsed.payload;
    try {
      if (header.gzip) payload = gunzipSync(payload);
    } catch {
      await this.delete(key);
      return null;
    }

    return { payload, kind: header.kind };
  }

  async write(
    key: string,
    raw: Buffer,
    kind: EntryHeader["kind"],
    ttlMs?: number,
  ): Promise<void> {
    checkPayloadSize(raw.byteLength, `cache write for ${key}`);
    let payload = raw;
    let gzip = false;
    if (raw.byteLength >= MIN_COMPRESSIBLE_BYTES && !looksCompressed(raw)) {
      const deflated = gzipSync(raw);
      if (deflated.byteLength < raw.byteLength * MIN_COMPRESSION_RATIO) {
        payload = deflated;
        gzip = true;
      }
    }

    const header: EntryHeader = {
      expiresAt: ttlMs && ttlMs > 0 ? Date.now() + ttlMs : null,
      kind,
      gzip,
    };
    const file = Buffer.concat([
      Buffer.from(`${JSON.stringify(header)}\n`, "utf8"),
      payload,
    ]);

    await (await corePlatform()).jobCacheWrite(this.scope, this.name(key), file);
  }

  async readBytes(key: string): Promise<Buffer | null> {
    const entry = await this.read(key);
    return entry && entry.kind === "b" ? entry.payload : null;
  }

  writeBytes(key: string, bytes: Buffer, ttlMs?: number): Promise<void> {
    return this.write(key, bytes, "b", ttlMs);
  }

  async readJson<T>(key: string): Promise<T | null> {
    const entry = await this.read(key);
    if (entry?.kind !== "j") return null;
    try {
      return JSON.parse(entry.payload.toString("utf8")) as T;
    } catch {
      await this.delete(key);
      return null;
    }
  }

  writeJson(key: string, value: unknown, ttlMs?: number): Promise<void> {
    return this.write(
      key,
      Buffer.from(JSON.stringify(value ?? null), "utf8"),
      "j",
      ttlMs,
    );
  }

  async get(key: string): Promise<{ hit: boolean; value: unknown }> {
    const entry = await this.read(key);
    if (!entry) return { hit: false, value: null };
    if (entry.kind === "b") {
      return { hit: true, value: { [BYTES_KEY]: entry.payload.toString("base64") } };
    }
    try {
      return { hit: true, value: JSON.parse(entry.payload.toString("utf8")) };
    } catch {
      await this.delete(key);
      return { hit: false, value: null };
    }
  }

  set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    return isBytesEnvelope(value)
      ? this.writeBytes(key, Buffer.from(value[BYTES_KEY], "base64"), ttlMs)
      : this.writeJson(key, value, ttlMs);
  }

  async delete(key: string): Promise<void> {
    await (await corePlatform()).jobCacheDelete(this.scope, this.name(key));
  }
}
