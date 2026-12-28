import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPageRequest,
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  type TestUserSession,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7602;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);
const page = createPageRequest(BASE_URL);

let serverProcess: TestServerProcess;
let owner: TestUserSession;
let newcomer: TestUserSession;

async function createSpace(user: TestUserSession, slug: string): Promise<string> {
  const response = await apiRequest("/api/v1/spaces", user.token, {
    method: "POST",
    body: JSON.stringify({ name: slug, slug }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).space.id;
}

async function redirectOf(user: TestUserSession, path: string) {
  const response = await page(path, user.token);
  return response.headers.get("location") ?? response.status;
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_EMAIL_AUTH: "1",
    VEKTOR_SPACES_OVERVIEW: "0",
    AUTH_SECRET: process.env.AUTH_SECRET ?? "spaces-overview-test-secret",
  });
  await waitForServer(BASE_URL);
  owner = await createTestUser(BASE_URL, "Overview Owner");
  newcomer = await createTestUser(BASE_URL, "Overview Newcomer");
});

afterAll(() => serverProcess?.kill());

describe("an instance without the spaces overview", () => {
  it("shows /spaces only to somebody without a space, with an invitation or creating one", async () => {
    expect(await redirectOf(newcomer, "/")).toBe("/spaces");
    expect(await redirectOf(newcomer, "/spaces")).toBe(200);

    const spaceId = await createSpace(owner, "overview-shared");
    await createSpace(newcomer, "overview-own");
    expect(await redirectOf(newcomer, "/spaces?tab=users")).toBe("/overview-own");
    expect(await redirectOf(newcomer, "/spaces?create")).toBe(200);

    const invite = await apiRequest(
      `/api/v1/spaces/${spaceId}/invitations`,
      owner.token,
      {
        method: "POST",
        body: JSON.stringify({ email: newcomer.email, role: "viewer" }),
      },
    );
    const { id } = (await invite.json()).invitation;
    expect(await redirectOf(newcomer, "/spaces")).toBe(200);

    await apiRequest(`/api/v1/spaces/${spaceId}/invitations/${id}`, newcomer.token, {
      method: "DELETE",
    });
    expect(await redirectOf(newcomer, "/spaces")).toBe("/overview-own");
  });
});
