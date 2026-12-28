import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJobToken } from "#acl/jobToken.ts";
import {
  createApiRequest,
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

process.env.AUTH_SECRET ??= "attachment-test-secret-do-not-use-in-production";

const PORT = 7523;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);
const anonRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let ownerToken: string;
let spaceViewerToken: string;
let scopedToken: string;
let scopedUserId: string;
let outsiderToken: string;
let spaceId: string;

async function createDocument(title: string): Promise<string> {
  const response = await apiRequest(`/api/v1/spaces/${spaceId}/documents`, ownerToken, {
    method: "POST",
    body: JSON.stringify({ content: `<p>${title}</p>`, properties: { title } }),
  });
  if (!response.ok) {
    throw new Error(`Failed to create document (${response.status})`);
  }
  return (await response.json()).document.id;
}

async function upload(
  token: string | null,
  content: string,
  filename: string,
  documentId?: string,
): Promise<Response> {
  const query = new URLSearchParams({ filename });
  if (documentId) query.set("referenceId", documentId);

  return fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/uploads?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      ...(token ? { Cookie: `vektor.session_token=${token}` } : {}),
    },
    body: content,
  });
}

async function ownerUpload(content: string, documentId?: string): Promise<string> {
  const response = await upload(ownerToken, content, "note.txt", documentId);
  if (!response.ok) {
    throw new Error(`Failed to upload (${response.status})`);
  }
  return (await response.json()).url as string;
}

const grant = (body: Record<string, unknown>): Promise<Response> =>
  apiRequest(`/api/v1/spaces/${spaceId}/permissions`, ownerToken, {
    method: "POST",
    body: JSON.stringify({ type: "role", action: "grant", ...body }),
  });

async function grantSpaceRole(userId: string, role: string): Promise<void> {
  const response = await grant({ roleOrFeature: role, userId });
  if (!response.ok) {
    throw new Error(`Failed to grant space ${role} (${response.status})`);
  }
}

async function grantOnDocument(
  documentId: string,
  role: string,
  grantee: { userId?: string; groupId?: string },
  resourceType = "document",
): Promise<void> {
  const response = await grant({
    roleOrFeature: role,
    resourceType,
    resourceId: documentId,
    ...grantee,
  });
  if (!response.ok) {
    throw new Error(`Failed to grant ${resourceType} ${role} (${response.status})`);
  }
}

const listUploads = async (token?: string): Promise<string[]> => {
  const response = token
    ? await apiRequest(`/api/v1/spaces/${spaceId}/uploads`, token)
    : await anonRequest(`/api/v1/spaces/${spaceId}/uploads`);
  expect(response.status).toBe(200);
  const data = (await response.json()) as { files: { url: string }[] };
  return data.files.map((f) => f.url);
};

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_EMAIL_AUTH: "1",
    AUTH_SECRET: process.env.AUTH_SECRET,
  });
  await waitForServer(BASE_URL);

  const owner = await createTestUser(BASE_URL, "Attachment Owner", "test-att-owner");
  ownerToken = owner.token;
  const spaceViewer = await createTestUser(BASE_URL, "Space Viewer", "test-att-viewer");
  spaceViewerToken = spaceViewer.token;
  const scoped = await createTestUser(BASE_URL, "Scoped Editor", "test-att-scoped");
  scopedToken = scoped.token;
  scopedUserId = scoped.userId;
  const outsider = await createTestUser(BASE_URL, "Outsider", "test-att-outsider");
  outsiderToken = outsider.token;

  const spaceResponse = await apiRequest("/api/v1/spaces", ownerToken, {
    method: "POST",
    body: JSON.stringify({
      name: "Attachment Access Space",
      slug: `attachment-access-${Date.now()}`,
    }),
  });
  if (!spaceResponse.ok) {
    throw new Error(`Failed to create space (${spaceResponse.status})`);
  }
  spaceId = (await spaceResponse.json()).space.id;

  await grantSpaceRole(spaceViewer.userId, "viewer");
});

afterAll(() => {
  serverProcess?.kill();
});

describe("attachments of a publicly shared document", () => {
  it("serves the file to an anonymous reader of the document", async () => {
    const documentId = await createDocument("Public Media");
    const url = await ownerUpload("PUBLIC ATTACHMENT", documentId);
    await grantOnDocument(documentId, "viewer", { groupId: "public" });

    const response = await fetch(`${BASE_URL}${url}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("PUBLIC ATTACHMENT");
  });

  it("follows a public grant made at document_tree scope", async () => {
    const documentId = await createDocument("Public Tree Media");
    const url = await ownerUpload("TREE ATTACHMENT", documentId);
    await grantOnDocument(documentId, "viewer", { groupId: "public" }, "document_tree");

    const response = await fetch(`${BASE_URL}${url}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("TREE ATTACHMENT");
  });

  it("refuses an attachment of a document that is not shared", async () => {
    const documentId = await createDocument("Private Media");
    const url = await ownerUpload("PRIVATE ATTACHMENT", documentId);

    const response = await fetch(`${BASE_URL}${url}`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("PRIVATE ATTACHMENT");
  });

  it("keeps serving it after the same bytes are uploaded elsewhere", async () => {
    const shared = await createDocument("Shared Logo");
    const url = await ownerUpload("IDENTICAL BYTES", shared);
    await grantOnDocument(shared, "viewer", { groupId: "public" });
    expect((await fetch(`${BASE_URL}${url}`)).status).toBe(200);

    const private_ = await createDocument("Private Reuse");
    const reupload = await upload(ownerToken, "IDENTICAL BYTES", "note.txt", private_);
    expect(reupload.status).toBe(200);
    expect((await reupload.json()).url).toBe(url);

    const anonymous = await fetch(`${BASE_URL}${url}`);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.text()).toBe("IDENTICAL BYTES");
  });

  it("withdraws the attachment when the shared document is archived", async () => {
    const documentId = await createDocument("Archived Media");
    const url = await ownerUpload("ARCHIVED ATTACHMENT", documentId);
    await grantOnDocument(documentId, "viewer", { groupId: "public" });
    expect((await fetch(`${BASE_URL}${url}`)).status).toBe(200);

    const archived = await apiRequest(
      `/api/v1/spaces/${spaceId}/documents/${documentId}`,
      ownerToken,
      { method: "DELETE" },
    );
    expect(archived.status).toBe(200);

    expect((await fetch(`${BASE_URL}${url}`)).status).toBe(404);
    const asSpaceViewer = await apiRequest(url, spaceViewerToken);
    expect(asSpaceViewer.status).toBe(403);
  });
});

describe("attachments for a document-scoped grantee", () => {
  it("serves and lists an attachment of the document they were granted", async () => {
    const documentId = await createDocument("Shared With Carol");
    const url = await ownerUpload("SCOPED ATTACHMENT", documentId);
    await grantOnDocument(documentId, "editor", { userId: scopedUserId });

    const served = await apiRequest(url, scopedToken);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("SCOPED ATTACHMENT");

    expect(await listUploads(scopedToken)).toContain(url);
  });

  it("accepts an upload attached to that document", async () => {
    const documentId = await createDocument("Carol Uploads Here");
    await grantOnDocument(documentId, "editor", { userId: scopedUserId });

    const response = await upload(scopedToken, "CAROL UPLOAD", "carol.txt", documentId);
    expect(response.status).toBe(200);

    const url = (await response.json()).url as string;
    const served = await apiRequest(url, scopedToken);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("CAROL UPLOAD");
  });

  it("accepts that upload through a job token too", async () => {
    const documentId = await createDocument("Carol's Agent Uploads Here");
    await grantOnDocument(documentId, "editor", { userId: scopedUserId });

    const response = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads?filename=agent.txt&referenceId=${documentId}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "X-Job-Token": createJobToken(spaceId, scopedUserId, { app: "test" }),
        },
        body: "AGENT UPLOAD",
      },
    );
    expect(response.status).toBe(200);

    const url = (await response.json()).url as string;
    const served = await apiRequest(url, scopedToken);
    expect(await served.text()).toBe("AGENT UPLOAD");
  });

  it("refuses an upload with no document, which belongs to the space", async () => {
    const response = await upload(scopedToken, "SPACE WIDE", "loose.txt");
    expect(response.status).toBe(403);
  });

  it("refuses an attachment of a document they were not granted", async () => {
    const documentId = await createDocument("Not Carol's");
    const url = await ownerUpload("OFF LIMITS", documentId);

    const response = await apiRequest(url, scopedToken);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("OFF LIMITS");

    expect(await listUploads(scopedToken)).not.toContain(url);
  });

  it("refuses everything to a user with no grant in the space", async () => {
    const documentId = await createDocument("Outsider Test");
    const url = await ownerUpload("OUTSIDER DENIED", documentId);

    const served = await apiRequest(url, outsiderToken);
    expect([401, 403]).toContain(served.status);
    expect(await served.text()).not.toContain("OUTSIDER DENIED");

    expect(await listUploads(outsiderToken)).not.toContain(url);

    const posted = await upload(outsiderToken, "OUTSIDER UPLOAD", "nope.txt", documentId);
    expect([401, 403]).toContain(posted.status);
  });
});

describe("conditional requests", () => {
  it("answers 304 for a validator the caller already holds", async () => {
    const documentId = await createDocument("Cached Media");
    const url = await ownerUpload("CACHED ATTACHMENT", documentId);
    await grantOnDocument(documentId, "viewer", { groupId: "public" });

    const first = await fetch(`${BASE_URL}${url}`);
    const etag = first.headers.get("etag");
    expect(first.status).toBe(200);
    expect(etag).toMatch(/^"..*"$/);

    const revalidated = await fetch(`${BASE_URL}${url}`, {
      headers: { "If-None-Match": etag as string },
    });
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");
  });

  it("serves the bytes when the caller's validator is stale", async () => {
    const documentId = await createDocument("Stale Media");
    const url = await ownerUpload("FRESH ATTACHMENT", documentId);
    await grantOnDocument(documentId, "viewer", { groupId: "public" });

    const response = await fetch(`${BASE_URL}${url}`, {
      headers: { "If-None-Match": '"not-the-stored-one"' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("FRESH ATTACHMENT");
  });

  it("revalidates before authorizing nothing — a 304 still needs access", async () => {
    const documentId = await createDocument("Private Cached Media");
    const url = await ownerUpload("PRIVATE CACHED", documentId);

    const response = await fetch(`${BASE_URL}${url}`, {
      headers: { "If-None-Match": "*" },
    });
    expect(response.status).toBe(404);
  });
});

describe("the upload listing", () => {
  it("shows an anonymous caller the shared documents' files and nothing else", async () => {
    const shared = await createDocument("Listed Publicly");
    const sharedUrl = await ownerUpload("LISTED PUBLIC", shared);
    await grantOnDocument(shared, "viewer", { groupId: "public" });

    const hidden = await createDocument("Not Listed");
    const hiddenUrl = await ownerUpload("LISTED PRIVATE", hidden);
    const loose = await ownerUpload("LISTED LOOSE");

    const listed = await listUploads();
    expect(listed).toContain(sharedUrl);
    expect(listed).not.toContain(hiddenUrl);
    expect(listed).not.toContain(loose);
  });
});

describe("space-wide uploads", () => {
  it("keeps serving a file that belongs to no document to space members", async () => {
    const url = await ownerUpload("LOOSE UPLOAD");

    const asViewer = await apiRequest(url, spaceViewerToken);
    expect(asViewer.status).toBe(200);
    expect(await asViewer.text()).toBe("LOOSE UPLOAD");

    expect(await listUploads(spaceViewerToken)).toContain(url);
    expect(await listUploads(scopedToken)).not.toContain(url);
  });

  it("blocks reading or deleting internal space blobs via the upload endpoint", async () => {
    for (const internalPath of [
      "shell-snapshots/session_1.gz",
      "git/doc_1/state.json",
      "documents/doc_1/content.html",
      "artifacts/workflow/run_1/resume.json",
    ]) {
      const getRes = await apiRequest(
        `/api/v1/spaces/${spaceId}/uploads/${internalPath}`,
        spaceViewerToken,
      );
      expect(getRes.status, `GET ${internalPath}`).toBe(404);

      const delRes = await apiRequest(
        `/api/v1/spaces/${spaceId}/uploads/${internalPath}`,
        ownerToken,
        { method: "DELETE" },
      );
      expect(delRes.status, `DELETE ${internalPath}`).toBe(404);
    }
  });
});
