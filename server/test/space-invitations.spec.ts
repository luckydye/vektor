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

const PORT = 7601;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);
const page = createPageRequest(BASE_URL);
const makeUser = (name: string) => createTestUser(BASE_URL, name, "test-invitations");

let serverProcess: TestServerProcess;
let owner: TestUserSession;
let guest: TestUserSession;
let outsider: TestUserSession;
let spaceId: string;

async function invite(email: string, role = "viewer", by = owner) {
  const response = await apiRequest(`/api/v1/spaces/${spaceId}/invitations`, by.token, {
    method: "POST",
    body: JSON.stringify({ email, role }),
  });
  return { status: response.status, body: await response.json() };
}

function answer(user: TestUserSession, id: string, method: "POST" | "DELETE") {
  return apiRequest(`/api/v1/spaces/${spaceId}/invitations/${id}`, user.token, {
    method,
  }).then(({ status }) => status);
}

async function received(user: TestUserSession, query = ""): Promise<string[]> {
  const response = await apiRequest(`/api/v1/users/me/invitations${query}`, user.token);
  expect(response.status).toBe(200);
  return (await response.json()).invitations.map(({ id }: { id: string }) => id);
}

async function open(): Promise<string[]> {
  const response = await apiRequest(`/api/v1/spaces/${spaceId}/invitations`, owner.token);
  expect(response.status).toBe(200);
  return (await response.json()).invitations.map(({ id }: { id: string }) => id);
}

const roleOf = async (user: TestUserSession) => {
  const response = await apiRequest(
    `/api/v1/spaces/${spaceId}/permissions/me`,
    user.token,
  );
  return response.ok ? (await response.json()).role : null;
};

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_EMAIL_AUTH: "1",
    AUTH_SECRET: process.env.AUTH_SECRET ?? "space-invitations-test-secret",
  });
  await waitForServer(BASE_URL);
  owner = await makeUser("Inviting Owner");
  guest = await makeUser("Invited Guest");
  outsider = await makeUser("Outsider");

  const response = await apiRequest("/api/v1/spaces", owner.token, {
    method: "POST",
    body: JSON.stringify({ name: "Invitations", slug: `invitations-${Date.now()}` }),
  });
  spaceId = (await response.json()).space.id;
});

afterAll(() => serverProcess?.kill());

describe("space invitations", () => {
  it("gives access only once the invited person accepts", async () => {
    const { body } = await invite(guest.email.toUpperCase());
    const { id } = body.invitation;
    expect(body.emailStatus).toBe("sent");
    expect(await roleOf(guest)).toBeNull();
    expect(await received(guest)).toEqual([id]);
    const home = await page("/", guest.token);
    expect(home.headers.get("location")).toBe("/spaces");

    const again = await invite(guest.email, "editor");
    expect(again.body.invitation).toMatchObject({ id, permission: "editor" });

    const answers = [answer(guest, id, "POST"), answer(guest, id, "POST")];
    expect((await Promise.all(answers)).sort()).toEqual([200, 404]);
    expect(await roleOf(guest)).toBe("editor");
    expect(await open()).toEqual([]);
    expect((await invite(guest.email)).status).toBe(400);
  });

  it("keeps an invitation from everybody it was not sent to", async () => {
    const email = `not-yet-${Date.now()}@example.com`;
    const { id } = (await invite(email)).body.invitation;

    expect((await invite(outsider.email, "owner", outsider)).status).toBe(403);
    expect(await received(outsider, `?id=${id}`)).toEqual([]);
    expect(await answer(outsider, id, "POST")).toBe(404);
    expect(await answer(outsider, id, "DELETE")).toBe(404);
    // A member who is no owner cannot withdraw it either.
    expect(await answer(guest, id, "DELETE")).toBe(404);
    expect(await open()).toEqual([id]);
    expect(await answer(owner, id, "DELETE")).toBe(200);
  });

  it("can be declined and withdrawn", async () => {
    const declined = (await invite(outsider.email)).body.invitation.id;
    expect(await answer(outsider, declined, "DELETE")).toBe(200);
    expect(await open()).toEqual([]);

    const withdrawn = (await invite(outsider.email)).body.invitation.id;
    expect(await answer(owner, withdrawn, "DELETE")).toBe(200);
    expect(await answer(outsider, withdrawn, "POST")).toBe(404);
    expect(await roleOf(outsider)).toBeNull();
  });

  it("refuses what is no address or no role", async () => {
    expect((await invite("nobody")).status).toBe(400);
    expect((await invite(outsider.email, "admin")).status).toBe(400);
  });
});
