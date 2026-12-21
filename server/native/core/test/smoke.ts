import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CorePlatform } from "../../../src/core/native/addon.ts";
import type { CorePlatform as CorePlatformHandle } from "../../../src/core/native/index.d.ts";

const dataDir = mkdtempSync(join(tmpdir(), "vektor-core-smoke-"));
const changes: unknown[] = [];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

try {
  const platform: CorePlatformHandle = await CorePlatform.open(
    (payload: string) => changes.push(JSON.parse(payload)),
    JSON.stringify({ dataDir, inMemoryDb: true }),
  );
  const actor = JSON.stringify({ userId: "user_1" });
  await platform.createSpace(
    "space_smoke",
    "Smoke",
    "smoke",
    JSON.stringify({ kind: "memory" }),
    actor,
  );
  assert(platform.openSpaceCount() === 1, "the created space is open");

  const space = await platform.space("space_smoke", actor);
  const txSpace = space.withActor(actor);

  await txSpace.tx(async (id: number) => {
    const stored = JSON.parse(
      await txSpace.txInvoke(
        id,
        "documents.storeContent",
        JSON.stringify({ id: "doc_1", content: "<p>hello</p>" }),
      ),
    );
    await txSpace.txInvoke(
      id,
      "documents.create",
      JSON.stringify({ slug: "hello", stored, properties: { title: "Hello" } }),
    );
  });

  let rolledBack = false;
  try {
    await txSpace.tx(async (id: number) => {
      await txSpace.txInvoke(
        id,
        "documents.patchProperties",
        JSON.stringify({ id: "doc_1", patch: { title: "rolled back" } }),
      );
      throw new Error("rollback");
    });
  } catch {
    rolledBack = true;
  }
  assert(rolledBack, "a throwing transaction rejects");

  const document = JSON.parse(
    await space.invoke("documents.get", JSON.stringify({ id: "doc_1" })),
  );
  assert(document?.properties?.title === "Hello", "the committed title survived");
  assert(changes.length > 0, "commits publish a change set");

  const chunks = ["hello ", "streams", null];
  const pull = async () => {
    const chunk = chunks.shift() ?? null;
    return chunk === null ? null : Buffer.from(chunk);
  };
  const upload = JSON.parse(await space.storeUpload("notes.txt", null, "text/plain", pull));
  assert(upload.size === 13, "a streamed upload is stored whole");
  const body = await platform.blobReadStream("blobs", "space_smoke", upload.key, 6, 12);
  assert(String(await body?.next()) === "streams", "a range streams back");
  assert((await body?.next()) === null, "a drained body ends");

  let failed = false;
  try {
    await platform.blobPutStream("blobs", "space_smoke", "ab/broken.txt", async () => {
      throw new Error("client went away");
    });
  } catch {
    failed = true;
  }
  assert(failed, "a failing source rejects the write");
  assert(
    (await platform.blobRead("blobs", "space_smoke", "ab/broken.txt")) === null,
    "a failed write leaves no blob",
  );

  const commit = JSON.parse(
    await platform.gitCommit(
      "space_smoke",
      "doc_repo",
      JSON.stringify({
        branch: "main",
        message: "First",
        author: { name: "Smoke", email: "smoke@vektor" },
      }),
      [{ path: "index.html", content: Buffer.from("<h1>Hi</h1>") }],
    ),
  );
  const overview = JSON.parse(await platform.gitOverview("space_smoke", "doc_repo"));
  assert(overview.head.oid === commit.commit, "a commit becomes the head of its branch");

  await platform.purgeSpace("space_smoke");
  console.log("native/core smoke: ok");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
