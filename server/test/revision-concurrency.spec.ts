import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteSpace } from "#db/space/spaces.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";
import { platform } from "./helpers/platform.ts";

const PORT = 7525;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let spaceId: string;

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_API_ONLY: "1",
  });
  await waitForServer(BASE_URL);

  const response = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({
      name: "Revision Concurrency Space",
      slug: `revision-concurrency-${Date.now()}`,
    }),
  });
  expect(response.status).toBe(201);
  spaceId = (await response.json()).space.id;
});

afterAll(async () => {
  serverProcess?.kill();
  if (spaceId) await deleteSpace(platform, spaceId);
});

function documentPath(id: string, suffix = ""): string {
  return `/api/v1/spaces/${spaceId}/documents/${id}${suffix}`;
}

async function createDocument(title: string): Promise<string> {
  const response = await apiRequest(`/api/v1/spaces/${spaceId}/documents`, {
    method: "POST",
    body: JSON.stringify({ content: "<p>initial</p>", properties: { title } }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).document.id;
}

function concurrentSaves(id: string, count: number): Promise<Response[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) =>
      apiRequest(documentPath(id), {
        method: "POST",
        body: JSON.stringify({ html: `<p>save ${index}</p>` }),
      }),
    ),
  );
}

async function revisionRows(id: string): Promise<{ rev: number; checksum: string }[]> {
  const response = await apiRequest(documentPath(id, "/revisions"));
  expect(response.status).toBe(200);
  return (await response.json()).revisions;
}

async function revisionNumbers(id: string): Promise<number[]> {
  return (await revisionRows(id)).map((revision) => revision.rev);
}

async function documentMeta(id: string): Promise<{
  currentRev: number;
  publishedRev: number | null;
}> {
  const response = await apiRequest(documentPath(id));
  expect(response.status).toBe(200);
  return (await response.json()).document;
}

async function revisionContent(id: string, rev: number): Promise<string> {
  const response = await apiRequest(documentPath(id, `?rev=${rev}`));
  expect(response.status).toBe(200);
  return (await response.json()).revision.content;
}

async function publish(id: string, rev: number): Promise<void> {
  const response = await apiRequest(documentPath(id), {
    method: "PATCH",
    body: JSON.stringify({ publishedRev: rev }),
  });
  expect(response.status).toBe(200);
}

describe("concurrent saves of one document", () => {
  it("gives every stored revision its own number", async () => {
    const id = await createDocument("Racing saves");

    const responses = await concurrentSaves(id, 15);
    const reported = await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(200);
        return (await response.json()).revision.rev as number;
      }),
    );

    const revs = await revisionNumbers(id);
    expect(revs.length).toBeGreaterThan(0);
    expect(new Set(revs).size).toBe(revs.length);
    expect(new Set(reported).size).toBeLessThanOrEqual(revs.length);
    for (const rev of reported) expect(revs).toContain(rev);
  });

  it("leaves currentRev pointing at the newest revision", async () => {
    const id = await createDocument("Racing pointer");

    await concurrentSaves(id, 10);

    const revs = await revisionNumbers(id);
    expect((await documentMeta(id)).currentRev).toBe(Math.max(...revs));
  });

  it("coalesces racing saves into the revision they all overwrite", async () => {
    const id = await createDocument("Racing overwrites");

    const firstSave = await apiRequest(documentPath(id), {
      method: "POST",
      body: JSON.stringify({ html: "<p>base body</p>" }),
    });
    expect(firstSave.status).toBe(200);
    const rev = (await firstSave.json()).revision.rev as number;

    const responses = await concurrentSaves(id, 10);
    const reported = await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(200);
        return (await response.json()).revision.rev as number;
      }),
    );

    expect(reported).toEqual(Array.from({ length: 10 }, () => rev));
    expect(await revisionNumbers(id)).toEqual([rev]);
    expect((await documentMeta(id)).currentRev).toBe(rev);
    const content = await revisionContent(id, rev);
    expect(content).toMatch(/^<p>save \d<\/p>$/);
    const [stored] = await revisionRows(id);
    expect(stored.checksum).toBe(
      createHash("sha256").update(content, "utf-8").digest("hex"),
    );
  });

  it("cannot overwrite the published revision by racing saves against it", async () => {
    const id = await createDocument("Racing publish");

    const firstSave = await apiRequest(documentPath(id), {
      method: "POST",
      body: JSON.stringify({ html: "<p>published body</p>" }),
    });
    expect(firstSave.status).toBe(200);
    const publishedRev = (await firstSave.json()).revision.rev;
    await publish(id, publishedRev);

    await concurrentSaves(id, 20);

    const revs = await revisionNumbers(id);
    expect(new Set(revs).size).toBe(revs.length);
    expect(await revisionContent(id, publishedRev)).toContain("published body");
    expect((await documentMeta(id)).publishedRev).toBe(publishedRev);
  });
});


