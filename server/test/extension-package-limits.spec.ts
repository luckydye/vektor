import { beforeEach, describe, expect, it } from "vitest";
import { extractFile, extractManifest } from "#extensions/manifest.ts";
import {
  clearExtensionPackageCache,
  extensionPackageCacheStats,
  MAX_PACKAGE_ENTRY_BYTES,
} from "#extensions/packageCache.ts";
import { createZipBuffer, unzipSync } from "#utils/zip.ts";

const MB = 1024 * 1024;

function zeros(bytes: number): Buffer {
  return Buffer.alloc(bytes);
}

function manifestEntry(extra: Record<string, unknown> = {}) {
  return {
    name: "manifest.json",
    data: Buffer.from(
      JSON.stringify({
        id: "bomb-test",
        name: "Bomb Test",
        version: "1.0.0",
        entries: {},
        ...extra,
      }),
    ),
  };
}

describe("unzipSync limits", () => {
  it("rejects an entry that inflates past the entry limit", () => {
    const archive = createZipBuffer([{ name: "big.bin", data: zeros(2 * MB) }]);
    expect(archive.length).toBeLessThan(64 * 1024);

    expect(() =>
      unzipSync(archive, { maxEntryBytes: MB, maxTotalBytes: 8 * MB }),
    ).toThrow(/decompresses to 2097152 bytes, over the 1048576 byte entry limit/);
  });

  it("rejects an archive whose entries together pass the total limit", () => {
    const archive = createZipBuffer([
      { name: "a.bin", data: zeros(MB) },
      { name: "b.bin", data: zeros(MB) },
      { name: "c.bin", data: zeros(MB) },
    ]);

    expect(() => unzipSync(archive, { maxTotalBytes: 2 * MB })).toThrow(
      /more than the 2097152 byte archive limit/,
    );
  });

  it("unpacks an archive inside the limits", () => {
    const archive = createZipBuffer([{ name: "a.txt", data: Buffer.from("hello") }]);
    const files = unzipSync(archive, { maxTotalBytes: MB });
    expect(Buffer.from(files["a.txt"]).toString("utf-8")).toBe("hello");
  });

  it("rejects a STORED entry with spoofed originalSize = 0 exceeding the limit", () => {
    const raw = Buffer.alloc(1024, 0x41);
    const archive = Buffer.from(
      // Build a valid STORED (level 0) zip, then zero out uncompressed size in central directory
      createZipBuffer([{ name: "stored.bin", data: raw }]),
    );
    // Use fflate zipSync level 0 directly via a minimal STORED zip header
    const name = Buffer.from("stored.bin");
    const localHeader = Buffer.alloc(30 + name.length + raw.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8); // method 0 = STORED
    localHeader.writeUInt32LE(raw.length, 18); // compressed size
    localHeader.writeUInt32LE(0, 22); // spoofed uncompressed size = 0
    localHeader.writeUInt16LE(name.length, 26);
    name.copy(localHeader, 30);
    raw.copy(localHeader, 30 + name.length);

    const centralDir = Buffer.alloc(46 + name.length);
    centralDir.writeUInt32LE(0x02014b50, 0);
    centralDir.writeUInt16LE(20, 4);
    centralDir.writeUInt16LE(20, 6);
    centralDir.writeUInt16LE(0, 10); // method 0 = STORED
    centralDir.writeUInt32LE(raw.length, 20); // compressed size
    centralDir.writeUInt32LE(0, 24); // spoofed originalSize = 0
    centralDir.writeUInt16LE(name.length, 28);
    name.copy(centralDir, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(localHeader.length, 16);

    const spoofed = Buffer.concat([localHeader, centralDir, eocd]);
    expect(archive.length).toBeGreaterThan(0);
    expect(() => unzipSync(spoofed, { maxEntryBytes: 512, maxTotalBytes: 512 })).toThrow(
      /over the 512 byte entry limit/,
    );
  });

  it("rejects an archive exceeding maxEntries", () => {
    const archive = createZipBuffer([
      { name: "1.txt", data: Buffer.from("a") },
      { name: "2.txt", data: Buffer.from("b") },
      { name: "3.txt", data: Buffer.from("c") },
    ]);
    expect(() => unzipSync(archive, { maxEntries: 2 })).toThrow(/2 entry limit/);
  });
});

describe("extension package limits", () => {
  beforeEach(() => {
    clearExtensionPackageCache();
  });

  it("rejects a package with an oversized file", () => {
    const archive = createZipBuffer([
      manifestEntry(),
      { name: "big.bin", data: zeros(MAX_PACKAGE_ENTRY_BYTES + MB) },
    ]);

    expect(() => extractManifest(archive)).toThrow(/over the .* byte entry limit/);
    expect(() => extractFile(archive, "manifest.json")).toThrow(
      /over the .* byte entry limit/,
    );
  });

  it("accepts a package inside the limits", () => {
    const archive = createZipBuffer([
      manifestEntry({ jobs: [{ id: "noop", name: "Noop", entry: "jobs/noop.mjs" }] }),
      { name: "jobs/noop.mjs", data: Buffer.from("export default () => ({});\n") },
    ]);

    expect(extractManifest(archive).id).toBe("bomb-test");
    expect(extractFile(archive, "jobs/noop.mjs")?.toString("utf-8")).toContain("export");
  });
});

describe("extension package cache", () => {
  beforeEach(() => {
    clearExtensionPackageCache();
  });

  it("inflates a package once however often it is read", () => {
    const archive = createFilledPackage();

    extractManifest(archive);
    extractFile(archive, "asset.bin");
    extractFile(archive, "asset.bin");

    const stats = extensionPackageCacheStats();
    expect(stats.packages).toBe(1);
    expect(stats.bytes).toBeGreaterThanOrEqual(MB);
  });

  it("caches an updated package separately from the one it replaced", () => {
    extractManifest(createFilledPackage("v1"));
    extractManifest(createFilledPackage("v2"));

    expect(extensionPackageCacheStats().packages).toBe(2);
  });
});

function createFilledPackage(version = "1.0.0"): Buffer {
  return createZipBuffer([
    manifestEntry({ version }),
    { name: "asset.bin", data: zeros(MB) },
  ]);
}
