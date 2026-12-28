import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WS_PING } from "#realtime/protocol.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7621;
const BASE_URL = testBaseUrl(PORT);
const SITE = `spaces.localhost:${PORT}`;
const ACME = `acme.localhost:${PORT}`;
const GLOBEX = `globex.localhost:${PORT}`;
const apiRequest = createApiRequest(BASE_URL);

let server: TestServerProcess;
let acmeId: string;
let globexId: string;

function at(host: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${BASE_URL}${path}`, {
    ...init,
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...init.headers, Host: host },
  });
}

function createSpace(slug: string): Promise<Response> {
  return apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: slug, slug }),
  });
}

/** Whether a socket to the space answers a page of `origin`. */
function opensSocket(host: string, spaceId: string, origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${BASE_URL.replace("http", "ws")}/events/${spaceId}`, {
      headers: { Host: host, Origin: origin },
    });
    socket.onopen = () => socket.send(WS_PING);
    socket.onmessage = () => {
      socket.close();
      resolve(true);
    };
    socket.onclose = () => resolve(false);
    socket.onerror = () => resolve(false);
  });
}

beforeAll(async () => {
  server = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_SITE_URL: `http://${SITE}`,
    VEKTOR_SPACES_DOMAIN: "localhost",
  });
  await waitForServer(BASE_URL, 25_000);
  const created = await Promise.all(["acme", "globex"].map(createSpace));
  [acmeId, globexId] = await Promise.all(
    created.map(async (response) => (await response.json()).space.id),
  );
}, 60_000);

afterAll(() => {
  server?.kill();
});

describe("spaces on subdomains", () => {
  it("shows a space at its own host and leads there from the site", async () => {
    const page = await at(ACME, "/search?q=x");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("/search?q=x");
    expect(html).not.toContain("/acme/search?q=x");

    const old = await at(SITE, "/acme/search?q=x");
    expect(old.status).toBe(302);
    expect(old.headers.get("location")).toBe(`http://${ACME}/search?q=x`);
  });

  it("never leads away from the domain", async () => {
    const old = await at(SITE, "/acme//evil.test/");
    expect(old.headers.get("location")).toBe(`http://${ACME}//evil.test/`);
    const onHost = await at(ACME, "//evil.test/");
    expect(onHost.headers.get("location") ?? "").not.toContain("http://evil.test");
  });

  it("links a document by its path on the host", async () => {
    const created = await at(ACME, `/api/v1/spaces/${acmeId}/documents`, {
      method: "POST",
      body: JSON.stringify({ content: "<p>Hi</p>", properties: { title: "First" } }),
    });
    expect(created.status).toBe(201);
    const { document } = await created.json();

    expect((await at(ACME, `/doc/${document.slug}`)).status).toBe(200);
    const byId = await at(ACME, `/doc/${document.id}`);
    expect(byId.headers.get("location")).toBe(`http://${ACME}/doc/${document.slug}`);
  });

  it("sends the site's own pages back to the site", async () => {
    for (const path of ["/spaces", "/login", "/docs"]) {
      const response = await at(ACME, path);
      expect(response.headers.get("location")).toBe(`http://${SITE}${path}`);
    }
  });

  it("answers for no other space at the host of one", async () => {
    const other = `/api/v1/spaces/${globexId}/documents`;
    expect((await at(ACME, other)).status).toBe(403);
    expect((await at(GLOBEX, other)).status).toBe(200);
    expect((await at(SITE, other)).status).toBe(200);

    const own = `/api/v1/spaces/${acmeId}/documents`;
    expect((await at(ACME, own)).status).toBe(200);
    expect((await at(ACME, own, { headers: { "X-Space-Id": globexId } })).status).toBe(
      403,
    );

    for (const path of ["/api/v1/search?q=a", "/api/v1/users", "/api/v1/auth/cli"]) {
      expect((await at(ACME, path)).status, path).toBe(403);
      expect(
        (await at(ACME, path, { headers: { "X-Space-Id": acmeId } })).status,
        `${path} with X-Space-Id`,
      ).toBe(403);
      expect(
        (await at(ACME, `${path}${path.includes("?") ? "&" : "?"}space=${acmeId}`))
          .status,
        `${path} with ?space=`,
      ).toBe(403);
    }

    expect(
      (
        await at(ACME, "/api/v1/spaces", {
          method: "POST",
          body: JSON.stringify({ name: "Sub", slug: "sub" }),
        })
      ).status,
    ).toBe(403);

    const listed = await at(ACME, "/api/v1/spaces");
    expect(listed.status).toBe(200);
    const listedSpaces = (await listed.json()) as Array<{ slug: string }>;
    expect(listedSpaces.map((s) => s.slug)).toEqual(["acme"]);

    const token = (spaceId: string) =>
      at(ACME, "/api/v1/access-tokens", {
        method: "POST",
        body: JSON.stringify({ name: "t", spaceId }),
      });
    expect((await token(globexId)).status).toBe(403);
    expect((await token(acmeId)).status).toBe(201);
  });

  it("refuses requests and sockets a page of another space makes", async () => {
    const write = (origin: string) =>
      at(GLOBEX, `/api/v1/spaces/${globexId}/documents`, {
        method: "POST",
        headers: { Origin: `http://${origin}` },
        body: JSON.stringify({ content: "", properties: { title: "x" } }),
      });
    expect((await write(ACME)).status).toBe(403);
    expect((await write(GLOBEX)).status).toBe(201);

    expect(await opensSocket(GLOBEX, globexId, `http://${GLOBEX}`)).toBe(true);
    expect(await opensSocket(ACME, globexId, `http://${ACME}`)).toBe(false);
    expect(await opensSocket(GLOBEX, globexId, `http://${ACME}`)).toBe(false);
    expect(await opensSocket(SITE, globexId, `http://${ACME}`)).toBe(false);
    expect(await opensSocket(GLOBEX, globexId, "http://evil.test")).toBe(false);
    expect(await opensSocket(SITE, globexId, "http://evil.test")).toBe(false);
    expect(await opensSocket(GLOBEX, globexId, "null")).toBe(false);
  });

  it("keeps names that would pass for the service", async () => {
    for (const slug of ["support", "www", "doc", "vektor-support"]) {
      expect((await createSpace(slug)).status, slug).toBe(400);
    }
  });
});
