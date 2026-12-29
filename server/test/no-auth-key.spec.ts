import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7621;
const BASE_URL = testBaseUrl(PORT);
const KEY = "0123456789abcdef";

let server: TestServerProcess;

beforeAll(async () => {
  server = startTestServer(PORT, { VEKTOR_NO_AUTH: "1", VEKTOR_NO_AUTH_KEY: KEY });
  await waitForServer(BASE_URL);
});

afterAll(() => server.kill());

function enter(key: string, next: string): Promise<Response> {
  const query = new URLSearchParams({ key, next });
  return fetch(`${BASE_URL}/api/auth/local?${query}`, { redirect: "manual" });
}

function createSpace(slug: string, cookie?: string): Promise<Response> {
  return fetch(`${BASE_URL}/api/v1/spaces`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ name: slug, slug }),
  });
}

describe("no-auth mode with a key", () => {
  it("knows nobody without the key", async () => {
    const session = await fetch(`${BASE_URL}/api/auth/get-session`);
    expect(await session.json()).toBeNull();
    expect((await createSpace("keyless")).ok).toBe(false);
    expect((await createSpace("forged", "vektor.local-key=wrong")).ok).toBe(false);
  });

  it("trades the key for a cookie of the local user", async () => {
    const entered = await enter(KEY, "/spaces?tab=users");
    expect(entered.status).toBe(302);
    expect(entered.headers.get("location")).toBe(`${BASE_URL}/spaces?tab=users`);
    const setCookie = entered.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("HttpOnly");
    expect((await createSpace("with-key", setCookie.split(";")[0])).ok).toBe(true);
  });

  it("refuses a wrong key and a way off the server", async () => {
    expect((await enter("wrong", "/")).status).toBe(403);
    expect((await enter(KEY, "//elsewhere.example")).status).toBe(400);
  });
});
