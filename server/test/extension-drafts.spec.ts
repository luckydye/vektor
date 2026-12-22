import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createZipBuffer } from "#utils/zip.ts";
import {
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  type TestUserSession,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7594;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let owner: TestUserSession;
let editor: TestUserSession;
let spaceId: string;

function appZip(
  version: string,
  manifest: Record<string, unknown> = {},
  source = `// ${version}`,
): Uint8Array {
  return createZipBuffer(
    Object.entries({
      "manifest.json": JSON.stringify({
        id: "board",
        name: "Board",
        version,
        entries: { app: "app/main.js" },
        permissions: ["documents:read"],
        routes: [{ path: "board", title: "Board", placements: ["standalone", "home"] }],
        ...manifest,
      }),
      "app/main.js": source,
    }).map(([name, content]) => ({ name, data: Buffer.from(content) })),
  );
}

function saveDraft(user: TestUserSession, zip: Uint8Array): Promise<Response> {
  const form = new FormData();
  form.append("file", new File([zip], "board.zip", { type: "application/zip" }));
  return fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/extension-drafts`, {
    method: "POST",
    headers: {
      Cookie: `vektor.session_token=${user.token}`,
      Origin: new URL(BASE_URL).origin,
    },
    body: form,
  });
}

function request(user: TestUserSession, path: string, method = "GET", body?: unknown) {
  return apiRequest(`/api/v1/spaces/${spaceId}${path}`, user.token, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function installedVersion(): Promise<string | undefined> {
  const { extensions } = await (await request(owner, "/extensions")).json();
  return extensions.find((extension: { id: string }) => extension.id === "board")
    ?.version;
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    VEKTOR_EMAIL_AUTH: "1",
    AUTH_SECRET: "extension-drafts-test-secret",
  });
  await waitForServer(BASE_URL);
  owner = await createTestUser(BASE_URL, "Owner");
  editor = await createTestUser(BASE_URL, "Editor");

  const created = await apiRequest("/api/v1/spaces", owner.token, {
    method: "POST",
    body: JSON.stringify({ name: "Drafts", slug: "drafts-space" }),
  });
  spaceId = (await created.json()).space.id;
  const granted = await request(owner, "/permissions", "POST", {
    type: "role",
    roleOrFeature: "editor",
    userId: editor.userId,
    action: "grant",
  });
  expect(granted.ok).toBe(true);
}, 60_000);

afterAll(() => {
  serverProcess?.kill();
});

describe("app drafts", () => {
  it("goes live only when somebody who manages extensions applies what they saw", async () => {
    const saved = await saveDraft(editor, appZip("1.0.0"));
    expect(saved.status).toBe(201);
    expect(await installedVersion()).toBeUndefined();

    const seen = await (await request(editor, "/extension-drafts/board")).json();
    expect(seen.canApply).toBe(false);
    const reviewed = await (await request(owner, "/extension-drafts/board")).json();
    expect(reviewed.modules).toEqual({ "app/main.js": "// 1.0.0" });
    expect(reviewed.canApply).toBe(true);
    const { digest } = reviewed;
    expect(
      (await request(editor, "/extension-drafts/board", "POST", { digest })).status,
    ).toBe(403);

    expect((await saveDraft(editor, appZip("1.0.1"))).status).toBe(201);
    expect(
      (await request(owner, "/extension-drafts/board", "POST", { digest })).status,
    ).toBe(409);
    expect(await installedVersion()).toBeUndefined();

    const current = await (await request(owner, "/extension-drafts/board")).json();
    const applied = await request(owner, "/extension-drafts/board", "POST", {
      digest: current.digest,
    });
    expect(applied.status).toBe(200);
    expect(await installedVersion()).toBe("1.0.1");
    expect((await request(owner, "/extension-drafts/board")).status).toBe(404);
  });

  it("keeps what an update replaced, and restores it", async () => {
    expect((await saveDraft(editor, appZip("2.0.0"))).status).toBe(201);
    const { digest } = await (await request(owner, "/extension-drafts/board")).json();
    await request(owner, "/extension-drafts/board", "POST", { digest });
    expect(await installedVersion()).toBe("2.0.0");

    expect((await request(editor, "/extensions/board/versions")).status).toBe(403);
    const { versions } = await (
      await request(owner, "/extensions/board/versions")
    ).json();
    expect(versions.map(({ version }: { version: string }) => version)).toEqual([
      "1.0.1",
    ]);

    const restored = await request(owner, "/extensions/board/versions", "POST", {
      versionId: versions[0].id,
    });
    expect(restored.status).toBe(200);
    expect(await installedVersion()).toBe("1.0.1");
  });

  it("refuses a draft that would run in its reviewer's page", async () => {
    const response = await saveDraft(
      editor,
      appZip("3.0.0", { entries: { view: "app/main.js" }, permissions: undefined }),
    );
    expect(response.status).toBe(400);
  });

  it("names what is wrong in the code instead of saving it", async () => {
    const save = async (source: string) => {
      const response = await saveDraft(owner, appZip("9.0.0", {}, source));
      return { status: response.status, body: await response.text() };
    };
    const refused = await save(
      `import { html, view, nope } from "vektor";
import { x } from "./other.js";
view("board", () => html` +
        '`<v-page heading="Board">\n${[1].map(\n  () => html`<b></b>`,\n)}' +
        `
  <v-stack gap="small" colour="red"></v-stack>
  <v-chart></v-chart>
  <v-stat label="Won" />
</v-page>\`);`,
    );
    expect(refused.status).toBe(400);
    for (const problem of [
      'does not export \\"nope\\"',
      'cannot import \\"./other.js\\"',
      "app/main.js:7: <v-stack> takes gap=",
      'app/main.js:7: <v-stack> has no attribute \\"colour\\"',
      "app/main.js:8: The UI kit has no <v-chart>",
      "app/main.js:9: <v-stat> is never closed",
    ]) {
      expect(refused.body).toContain(problem);
    }

    const broken = await save("const = 1;");
    expect(broken.status).toBe(400);
    expect(broken.body).toContain("line 1");

    const fine = await save(`import { html, view } from "vektor";
view("board", () => html\`<v-page heading="Board">
  <v-stat label="Won" tone=\${undefined} .value=\${1} grow></v-stat><br />
</v-page>\`);`);
    expect(fine.status).toBe(201);
  });
});
