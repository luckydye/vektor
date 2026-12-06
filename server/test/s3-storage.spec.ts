import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3BlobStore } from "#platform/bun/s3BlobStore.ts";
import type { BlobStore } from "#files/storage.ts";
import { describeFileStorageContract } from "./helpers/fileStorageContract.ts";

const endpoint = process.env.VEKTOR_TEST_S3_ENDPOINT;

let storage: BlobStore;
let stagingDir: string;
const prefix = `test-${randomUUID()}`;
const SPACE = "space_1";

describe.skipIf(!endpoint)("s3 adapter", () => {
  beforeAll(() => {
    stagingDir = mkdtempSync(join(tmpdir(), "vektor-s3-staging-"));
    storage = createS3BlobStore({
      bucket: process.env.VEKTOR_TEST_S3_BUCKET ?? "vektor-test",
      endpoint,
      region: process.env.VEKTOR_TEST_S3_REGION ?? "us-east-1",
      accessKeyId: process.env.VEKTOR_TEST_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.VEKTOR_TEST_S3_SECRET_ACCESS_KEY,
      prefix,
      stagingDir,
    });
  });

  afterAll(() => {
    rmSync(stagingDir, { recursive: true, force: true });
  });

  describeFileStorageContract("contract", () => ({
    storage,
    space: SPACE,
    neighbour: "space_2",
  }));

  describe("object storage specifics", () => {
    it("keeps the serving URL identical to the local adapter", () => {
      expect(storage.url(SPACE, "ab/file.bin")).toBe(
        "/api/v1/spaces/space_1/uploads/ab/file.bin",
      );
    });

    it("stages a hashed upload without leaving the staging file behind", async () => {
      const body = new Response(Buffer.from("staged")).body;
      const stored = await storage.putHashed(
        SPACE,
        "bin",
        body as ReadableStream<Uint8Array>,
      );
      expect(await storage.read(SPACE, stored.key)).toEqual(Buffer.from("staged"));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(stagingDir)).toEqual([]);
    });
  });
});
