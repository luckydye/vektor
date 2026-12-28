import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  type TestUserSession,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7498;
const dataDir = mkdtempSync(path.join(tmpdir(), "vektor-mentions-"));
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let author: TestUserSession;
let commentReader: TestUserSession;
let documentReader: TestUserSession;
let spaceId: string;
let documentId: string;

interface OutboxRow {
  kind: string;
  sourceId: string;
  recipientUserId: string;
}

/** Read from the file, as the server's own email worker claims the rows at any moment. */
function outbox(): OutboxRow[] {
  const file = path.join(dataDir, "spaces", `${spaceId}.db`);
  using database = new Database(file, { readonly: true });
  return database
    .query<OutboxRow, []>(
      `SELECT kind, source_id AS sourceId, recipient_user_id AS recipientUserId
       FROM email_notification_outbox ORDER BY rowid`,
    )
    .all();
}

function kindsFor(rows: OutboxRow[], recipient: TestUserSession): string[] {
  return rows
    .filter((row) => row.recipientUserId === recipient.userId)
    .map((r) => r.kind);
}

function mentionMarkdown(user: TestUserSession): string {
  return `[@${user.name}](mention:${encodeURIComponent(user.email)})`;
}

function mentionHtml(user: TestUserSession): string {
  return `<user-mention email="${user.email}">@${user.name}</user-mention>`;
}

async function grantViewer(userId: string): Promise<void> {
  const response = await apiRequest(
    `/api/v1/spaces/${spaceId}/permissions`,
    author.token,
    {
      method: "POST",
      body: JSON.stringify({
        type: "role",
        roleOrFeature: "viewer",
        action: "grant",
        userId,
      }),
    },
  );
  expect(response.status).toBe(200);
}

async function comment(content: string, reference: string): Promise<string> {
  const response = await apiRequest(`/api/v1/spaces/${spaceId}/comments`, author.token, {
    method: "POST",
    body: JSON.stringify({ documentId, content, reference }),
  });
  expect(response.status).toBe(200);
  return (await response.json()).comment.id;
}

async function publish(html: string): Promise<void> {
  const saved = await apiRequest(
    `/api/v1/spaces/${spaceId}/documents/${documentId}`,
    author.token,
    { method: "POST", body: JSON.stringify({ html, mode: "revision" }) },
  );
  expect(saved.status).toBe(200);
  const rev = (await saved.json()).revision.rev;

  const published = await apiRequest(
    `/api/v1/spaces/${spaceId}/documents/${documentId}`,
    author.token,
    { method: "PATCH", body: JSON.stringify({ publishedRev: rev }) },
  );
  expect(published.status).toBe(200);
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_DATA_DIR: dataDir,
    VEKTOR_EMAIL_AUTH: "1",
    VEKTOR_API_ONLY: "1",
    AUTH_SECRET: process.env.AUTH_SECRET ?? "mention-notifications-test-secret",
  });
  await waitForServer(BASE_URL, 25_000, 200);

  author = await createTestUser(BASE_URL, "Ada Author", "mention-author");
  commentReader = await createTestUser(BASE_URL, "Bob Reader", "mention-comment");
  documentReader = await createTestUser(BASE_URL, "Grace Reader", "mention-doc");

  const spaceResponse = await apiRequest("/api/v1/spaces", author.token, {
    method: "POST",
    body: JSON.stringify({
      name: "Mention Notifications",
      slug: `mention-notifications-${Date.now()}`,
    }),
  });
  expect(spaceResponse.status).toBe(201);
  spaceId = (await spaceResponse.json()).space.id;

  await grantViewer(commentReader.userId);
  await grantViewer(documentReader.userId);

  const documentResponse = await apiRequest(
    `/api/v1/spaces/${spaceId}/documents`,
    author.token,
    {
      method: "POST",
      body: JSON.stringify({
        content: "<p>Locale handling</p>",
        properties: { title: "Locale handling" },
      }),
    },
  );
  expect(documentResponse.status).toBe(201);
  documentId = (await documentResponse.json()).document.id;
}, 60_000);

afterAll(() => {
  serverProcess?.kill();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Mention notifications", () => {
  it("queues a mention for someone the comment names and nothing else", async () => {
    const commentId = await comment(
      `Can you take a look, ${mentionMarkdown(commentReader)}?`,
      "block-1",
    );

    const rows = outbox().filter((row) => row.sourceId === commentId);

    expect(kindsFor(rows, commentReader)).toEqual(["comment_mention"]);
    expect(kindsFor(rows, author)).toEqual([]);
  });

  it("announces a document mention once, on the publish that introduced it", async () => {
    await publish(
      `<p>The locale is request-scoped.</p><p>Owner: ${mentionHtml(documentReader)} signs off.</p>`,
    );

    expect(kindsFor(outbox(), documentReader)).toEqual(["document_mention"]);

    await publish(
      `<p>The locale is request-scoped, finally.</p><p>Owner: ${mentionHtml(documentReader)} signs off.</p>`,
    );

    expect(kindsFor(outbox(), documentReader)).toEqual([
      "document_mention",
      "document_published",
    ]);
  });

  it("keeps a document mention out of the fan-out for unrelated comments", async () => {
    const commentId = await comment("No mention in this one.", "block-2");

    const rows = outbox().filter((row) => row.sourceId === commentId);

    expect(kindsFor(rows, documentReader)).toEqual([]);
  });
});
