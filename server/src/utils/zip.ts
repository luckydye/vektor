import {
  unzipSync as fflateUnzipSync,
  type Unzipped,
  type Zippable,
  zipSync,
} from "fflate";

export { type Unzipped, type Zippable, zipSync };

export interface UnzipLimits {
  maxTotalBytes?: number;
  maxEntryBytes?: number;
}

export const DEFAULT_MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function unzipSync(data: Uint8Array, limits: UnzipLimits = {}): Unzipped {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_UNZIPPED_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? maxTotalBytes;
  let totalBytes = 0;

  return fflateUnzipSync(data, {
    filter: (file) => {
      if (file.originalSize > maxEntryBytes) {
        throw new Error(
          `Zip entry '${file.name}' decompresses to ${file.originalSize} bytes, over the ${maxEntryBytes} byte entry limit`,
        );
      }
      totalBytes += file.originalSize;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `Zip decompresses to more than the ${maxTotalBytes} byte archive limit`,
        );
      }
      return true;
    },
  });
}

export function createZipBuffer(entries: ZipEntry[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) {
    files[entry.name] = new Uint8Array(entry.data);
  }
  return Buffer.from(zipSync(files, { level: 6 }));
}
