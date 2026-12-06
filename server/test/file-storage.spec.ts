import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BlobStore } from "#files/storage.ts";
import { createLocalBlobStore } from "#platform/bun/localBlobStore.ts";
import { describeFileStorageContract } from "./helpers/fileStorageContract.ts";

let root: string;
let storage: BlobStore;
const SPACE = "space_1";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vektor-storage-"));
  storage = createLocalBlobStore(root);
  mkdirSync(join(root, SPACE, "adir"), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describeFileStorageContract("local adapter", () => ({
  storage,
  space: SPACE,
  neighbour: "space_2",
}));

describe("local filesystem specifics", () => {
  it("is null for a directory, which is not a stored object", async () => {
    expect(await storage.stat(SPACE, "adir")).toBeNull();
  });

  it("does not delete a file outside the root that no space owns", async () => {
    const victim = join(root, "space_2", "loose.txt");
    writeFileSync(victim, "not yours");
    await storage.delete(SPACE, "../space_2/loose.txt");
    expect(existsSync(victim)).toBe(true);
  });
});
