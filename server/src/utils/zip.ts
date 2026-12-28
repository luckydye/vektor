import {
  unzipSync as fflateUnzipSync,
  type Unzipped,
  type Zippable,
  zipSync,
} from "fflate";

export { type Unzipped, type Zippable, zipSync };

interface UnzipLimits {
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
}

const DEFAULT_MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 2_000;

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function unzipSync(data: Uint8Array, limits: UnzipLimits = {}): Unzipped {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_UNZIPPED_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? maxTotalBytes;
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  let totalBytes = 0;
  let entryCount = 0;

  const entries = fflateUnzipSync(data, {
    filter: (file) => {
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new Error(`Zip contains more than the ${maxEntries} entry limit`);
      }
      const entryBytes = Math.max(file.originalSize, file.size);
      if (entryBytes > maxEntryBytes) {
        throw new Error(
          `Zip entry '${file.name}' decompresses to ${entryBytes} bytes, over the ${maxEntryBytes} byte entry limit`,
        );
      }
      totalBytes += entryBytes;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `Zip decompresses to more than the ${maxTotalBytes} byte archive limit`,
        );
      }
      return true;
    },
  });

  let actualTotal = 0;
  for (const [name, content] of Object.entries(entries)) {
    if (content.byteLength > maxEntryBytes) {
      throw new Error(
        `Zip entry '${name}' decompresses to ${content.byteLength} bytes, over the ${maxEntryBytes} byte entry limit`,
      );
    }
    actualTotal += content.byteLength;
    if (actualTotal > maxTotalBytes) {
      throw new Error(
        `Zip decompresses to more than the ${maxTotalBytes} byte archive limit`,
      );
    }
  }
  return entries;
}

export function createZipBuffer(entries: ZipEntry[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) {
    files[entry.name] = new Uint8Array(entry.data);
  }
  return Buffer.from(zipSync(files, { level: 6 }));
}
