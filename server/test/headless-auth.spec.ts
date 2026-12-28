import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WS_PING, WS_PONG, WsMsgType, wsDecode } from "#realtime/protocol.ts";
import {
  createTestUser,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7613;
const BASE_URL = testBaseUrl(PORT);
const CLIENT_ID = "vektor-headless";
const SUBJECT = "issuer-subject-1";
const EMAIL = "headless@example.com";

interface StubIssuer {
  origin: string;
  stop: () => void;
  tokenRequests: number;
  idTokenLifetime: number;
  groups: string[];
  refreshAllowed: boolean;
}

const { privateKey } = generateKeyPairSync("ed25519");
const publicJwk = {
  ...createPublicKey({ key: privateKey.export({ format: "jwk" }), format: "jwk" }).export(
    {
      format: "jwk",
    },
  ),
  kid: "stub",
  alg: "EdDSA",
};

function signJwt(claims: Record<string, unknown>, key = privateKey): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "EdDSA", kid: "stub", typ: "JWT" })}.${encode(claims)}`;
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
}

function startStubIssuer(): StubIssuer {
  const nonces = new Map<string, string>();
  const stub: StubIssuer = {
    origin: "",
    stop: () => {},
    tokenRequests: 0,
    idTokenLifetime: 3600,
    groups: ["editors", "vektor-admins"],
    refreshAllowed: true,
  };

  const idToken = (nonce?: string) => {
    const now = Math.floor(Date.now() / 1000);
    return signJwt({
      iss: stub.origin,
      aud: CLIENT_ID,
      sub: SUBJECT,
      iat: now,
      exp: now + stub.idTokenLifetime,
      email: EMAIL,
      email_verified: true,
      name: "Headless Person",
      groups: stub.groups,
      ...(nonce ? { nonce } : {}),
    });
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: stub.origin,
          authorization_endpoint: `${stub.origin}/authorize`,
          token_endpoint: `${stub.origin}/token`,
          jwks_uri: `${stub.origin}/jwks`,
          end_session_endpoint: `${stub.origin}/logout`,
        });
      }
      if (url.pathname === "/jwks") return Response.json({ keys: [publicJwk] });
      if (url.pathname === "/authorize") {
        const code = `code-${crypto.randomUUID()}`;
        nonces.set(code, url.searchParams.get("nonce") ?? "");
        const back = new URL(url.searchParams.get("redirect_uri") as string);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") as string);
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/token") {
        stub.tokenRequests += 1;
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") === "authorization_code") {
          const nonce = nonces.get(form.get("code") ?? "");
          if (nonce === undefined || !form.get("code_verifier")) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          nonces.delete(form.get("code") as string);
          return Response.json({
            id_token: idToken(nonce),
            refresh_token: `refresh-${crypto.randomUUID()}`,
          });
        }
        if (!stub.refreshAllowed) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({ id_token: idToken() });
      }
      return new Response("not found", { status: 404 });
    },
  });
  stub.origin = `http://127.0.0.1:${server.port}`;
  stub.stop = () => server.stop(true);
  return stub;
}

let issuer: StubIssuer;
let serverProcess: TestServerProcess;

function cookiesFrom(response: Response): string[] {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0] as string);
}

async function signIn(): Promise<string> {
  const start = await fetch(`${BASE_URL}/api/auth/oidc/sign-in?callbackURL=/spaces`, {
    redirect: "manual",
  });
  expect(start.status).toBe(302);
  const flowCookie = cookiesFrom(start).join("; ");
  const atIssuer = await fetch(start.headers.get("location") as string, {
    redirect: "manual",
  });
  const callback = await fetch(atIssuer.headers.get("location") as string, {
    redirect: "manual",
    headers: { Cookie: flowCookie },
  });
  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toBe("/spaces");
  const session = cookiesFrom(callback).find((cookie) =>
    cookie.startsWith("vektor.oidc_session="),
  );
  expect(session).toBeDefined();
  return session as string;
}

function getSession(cookie: string): Promise<Response> {
  return fetch(`${BASE_URL}/api/auth/get-session`, { headers: { Cookie: cookie } });
}

beforeAll(async () => {
  issuer = startStubIssuer();
  serverProcess = startTestServer(PORT, {
    VEKTOR_API_ONLY: "1",
    VEKTOR_SITE_URL: BASE_URL,
    AUTH_SECRET: "headless-auth-test-secret-do-not-use-in-production",
    VEKTOR_AUTH_ISSUER: issuer.origin,
    VEKTOR_AUTH_CLIENT_ID: CLIENT_ID,
    VEKTOR_AUTH_AUDIENCE: "vektor-api",
    VEKTOR_ADMIN_GROUPS: "vektor-admins",
  });
  await waitForServer(BASE_URL);
});

afterAll(() => {
  serverProcess?.kill();
  issuer?.stop();
});

describe("headless auth", () => {
  it("signs a browser in at the issuer and caches the person's profile", async () => {
    const cookie = await signIn();

    const session = await (await getSession(cookie)).json();
    expect(session.user).toMatchObject({
      id: SUBJECT,
      email: EMAIL,
      name: "Headless Person",
    });

    const me = await fetch(`${BASE_URL}/api/v1/users/me`, {
      headers: { Cookie: cookie },
    });
    expect(me.status).toBe(200);
    expect((await me.json()).isAdmin).toBe(true);
  });

  it("refuses a sign-in callback this browser did not start", async () => {
    const response = await fetch(
      `${BASE_URL}/api/auth/oidc/callback?code=code-x&state=forged`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(400);
  });

  it("authenticates an API client by the issuer's access token", async () => {
    await signIn();
    const now = Math.floor(Date.now() / 1000);
    const accessToken = signJwt({
      iss: issuer.origin,
      aud: "vektor-api",
      sub: SUBJECT,
      iat: now,
      exp: now + 300,
    });

    const me = await fetch(`${BASE_URL}/api/v1/users/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(me.status).toBe(200);
    expect((await me.json()).email).toBe(EMAIL);
  });

  it("creates one account when a new person's first requests arrive together", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (let person = 0; person < 5; person++) {
      const accessToken = signJwt({
        iss: issuer.origin,
        aud: "vektor-api",
        sub: `newcomer-${person}`,
        email: `newcomer-${person}@example.com`,
        iat: now,
        exp: now + 300,
      });
      const statuses = await Promise.all(
        Array.from({ length: 12 }, async () => {
          const response = await fetch(`${BASE_URL}/api/v1/users/me`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          return response.status;
        }),
      );
      expect(statuses).toEqual(Array(12).fill(200));
    }
  });

  it("refuses an access token the issuer did not sign, or not for this audience", async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer.origin, sub: SUBJECT, iat: now, exp: now + 300 };
    const forged = signJwt(
      { ...claims, aud: "vektor-api" },
      generateKeyPairSync("ed25519").privateKey,
    );
    const elsewhere = signJwt({ ...claims, aud: "another-service" });

    for (const token of [forged, elsewhere]) {
      const response = await fetch(`${BASE_URL}/api/v1/users/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(401);
    }
  });

  it("asks the issuer again once its verdict expires, once for parallel requests", async () => {
    issuer.idTokenLifetime = 1;
    const cookie = await signIn();
    issuer.idTokenLifetime = 3600;
    issuer.groups = ["editors"];
    await Bun.sleep(1_100);

    const before = issuer.tokenRequests;
    const responses = await Promise.all([
      getSession(cookie),
      getSession(cookie),
      getSession(cookie),
    ]);
    expect(issuer.tokenRequests).toBe(before + 1);
    for (const response of responses) {
      expect((await response.json()).user.id).toBe(SUBJECT);
      expect(
        cookiesFrom(response).some((c) => c.startsWith("vektor.oidc_session=")),
      ).toBe(true);
    }

    const me = await fetch(`${BASE_URL}/api/v1/users/me`, {
      headers: { Cookie: cookie },
    });
    expect((await me.json()).isAdmin).toBe(false);
    issuer.groups = ["editors", "vektor-admins"];
  });

  it("signs a browser out once the issuer stops honouring its refresh token", async () => {
    issuer.idTokenLifetime = 1;
    const cookie = await signIn();
    issuer.idTokenLifetime = 3600;
    issuer.refreshAllowed = false;
    await Bun.sleep(1_100);

    const response = await getSession(cookie);
    expect(await response.json()).toBeNull();
    expect(cookiesFrom(response)).toContain("vektor.oidc_session=");
    issuer.refreshAllowed = true;
  });

  it("accepts a live connection by the session cookie, and none without it", async () => {
    const cookie = await signIn();
    const created = await fetch(`${BASE_URL}/api/v1/spaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "Live", slug: "live" }),
    });
    expect(created.status).toBe(201);
    const url = `${BASE_URL.replace("http", "ws")}/events/${(await created.json()).space.id}`;

    const firstFrame = (headers: Record<string, string>) =>
      new Promise<WsMsgType | string>((resolve, reject) => {
        const socket = new WebSocket(url, { headers } as never);
        socket.binaryType = "arraybuffer";
        socket.onopen = () => socket.send(WS_PING);
        socket.onclose = () => reject(new Error("Closed without a frame"));
        socket.onmessage = ({ data }) => {
          resolve(
            typeof data === "string"
              ? data
              : wsDecode(new Uint8Array(data as ArrayBuffer)).type,
          );
          socket.close();
        };
      });
    expect(await firstFrame({ Cookie: cookie })).toBe(WS_PONG);
    expect(await firstFrame({})).toBe(WsMsgType.Error);
  });

  it("signs an app in through the browser, with a session of its own", async () => {
    const browser = await signIn();
    const verifier = "ab".repeat(32);
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const start = (cookie: string) =>
      fetch(`${BASE_URL}/api/auth/desktop-handoff/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ challenge }),
      });
    expect((await start("")).status).toBe(401);

    async function handoffCode(): Promise<string> {
      const started = await start(browser);
      expect(started.status).toBe(200);
      const atIssuer = await fetch((await started.json()).url, { redirect: "manual" });
      const callback = await fetch(atIssuer.headers.get("location") as string, {
        redirect: "manual",
        headers: { Cookie: [browser, ...cookiesFrom(started)].join("; ") },
      });
      expect(callback.status).toBe(302);
      expect(cookiesFrom(callback)).toEqual(["vektor.oidc_flow="]);
      const link = new URL(callback.headers.get("location") as string);
      expect(link.protocol).toBe("vektor-desktop:");
      return link.searchParams.get("code") as string;
    }
    const complete = (code: string, by: string) =>
      fetch(`${BASE_URL}/api/auth/desktop-handoff/complete?code=${code}&verifier=${by}`, {
        redirect: "manual",
      });

    expect((await complete(await handoffCode(), "cd".repeat(32))).status).toBe(401);

    const code = await handoffCode();
    const completed = await complete(code, verifier);
    expect(completed.status).toBe(302);
    expect(completed.headers.get("location")).toBe("/");
    const [app] = cookiesFrom(completed);
    expect((await (await getSession(app as string)).json()).user.id).toBe(SUBJECT);
    expect((await complete(code, verifier)).status).toBe(401);
  });

  it("signs out here and hands the browser to the issuer's logout", async () => {
    const cookie = await signIn();
    const response = await fetch(`${BASE_URL}/api/auth/sign-out`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(new URL(body.url).pathname).toBe("/logout");
    expect(cookiesFrom(response)).toContain("vektor.oidc_session=");
  });
});

describe("a session on a domain whose subdomains are spaces", () => {
  const port = 7622;
  const baseUrl = testBaseUrl(port);
  let server: TestServerProcess;

  beforeAll(async () => {
    server = startTestServer(port, {
      VEKTOR_API_ONLY: "1",
      VEKTOR_SITE_URL: `http://spaces.vektor.test:${port}`,
      VEKTOR_SPACES_DOMAIN: "vektor.test",
      AUTH_SECRET: "headless-auth-test-secret-do-not-use-in-production",
      VEKTOR_AUTH_ISSUER: issuer.origin,
      VEKTOR_AUTH_CLIENT_ID: CLIENT_ID,
    });
    await waitForServer(baseUrl);
  });

  afterAll(() => server?.kill());

  async function signInTowards(callbackURL: string): Promise<Response> {
    const start = await fetch(
      `${baseUrl}/api/auth/oidc/sign-in?callbackURL=${encodeURIComponent(callbackURL)}`,
      { redirect: "manual" },
    );
    const atIssuer = await fetch(start.headers.get("location") as string, {
      redirect: "manual",
    });
    const callback = new URL(atIssuer.headers.get("location") as string);
    return fetch(`${baseUrl}${callback.pathname}${callback.search}`, {
      redirect: "manual",
      headers: { Cookie: cookiesFrom(start).join("; ") },
    });
  }

  it("leads back to the space, where the session counts too", async () => {
    const target = `http://acme.vektor.test:${port}/doc/plan`;
    const signedIn = await signInTowards(target);
    expect(signedIn.headers.get("location")).toBe(target);
    const session = signedIn.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("vektor.oidc_session="));
    expect(session).toContain("Domain=vektor.test");

    const me = await fetch(`${baseUrl}/api/v1/users/me`, {
      headers: {
        Cookie: session?.split(";")[0] ?? "",
        Host: `acme.vektor.test:${port}`,
      },
    });
    expect((await me.json()).id).toBe(SUBJECT);
  });

  it("leads nowhere outside of the domain", async () => {
    for (const target of [
      "https://evil.test/",
      `http://vektor.test.evil.test:${port}/`,
      `http://evilvektor.test:${port}/`,
      `https://acme.vektor.test:${port}/`,
      `${baseUrl}//evil.test`,
      "//evil.test",
    ]) {
      expect((await signInTowards(target)).headers.get("location")).toBe("/");
    }
  });
});

describe.skipIf(
  process.env.VEKTOR_TEST_WORKER === "1" || process.env.VEKTOR_TEST_BASE_URL,
)("moving an instance with accounts to an issuer", () => {
  const port = 7620;
  const baseUrl = testBaseUrl(port);
  const dataDir = mkdtempSync(join(tmpdir(), "vektor-link-"));
  const settings = {
    VEKTOR_DATA_DIR: dataDir,
    VEKTOR_API_ONLY: "1",
    VEKTOR_SITE_URL: baseUrl,
    AUTH_SECRET: "headless-auth-test-secret-do-not-use-in-production",
  };
  let server: ReturnType<typeof Bun.spawn> | undefined;

  async function restart(env: Record<string, string>) {
    server?.kill();
    await server?.exited;
    server = startTestServer(port, { ...settings, ...env }) as ReturnType<
      typeof Bun.spawn
    >;
    await waitForServer(baseUrl);
  }

  function me(sub: string, email: string, claims: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({
      iss: issuer.origin,
      aud: CLIENT_ID,
      sub,
      email,
      iat: now,
      exp: now + 300,
      ...claims,
    });
    return fetch(`${baseUrl}/api/v1/users/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  afterAll(async () => {
    server?.kill();
    await server?.exited;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("links people to their account by email, once and only when told to", async () => {
    await restart({ VEKTOR_EMAIL_AUTH: "1" });
    const person = await createTestUser(baseUrl, "Existing Person", "existing");

    const headless = {
      VEKTOR_AUTH_ISSUER: issuer.origin,
      VEKTOR_AUTH_CLIENT_ID: CLIENT_ID,
    };
    await restart(headless);
    expect((await me("subject-a", person.email)).status).toBe(401);

    await restart({ ...headless, VEKTOR_AUTH_LINK_BY_EMAIL: "1" });
    const unverified = await me("subject-a", person.email, { email_verified: false });
    expect(unverified.status).toBe(401);
    const missingVerified = await me("subject-a", person.email);
    expect(missingVerified.status).toBe(401);

    const together = await Promise.all(
      Array.from({ length: 8 }, () =>
        me("subject-a", person.email.toUpperCase(), { email_verified: true }),
      ),
    );
    for (const response of together) {
      expect(response.status).toBe(200);
      expect((await response.json()).id).toBe(person.userId);
    }

    expect((await me("subject-b", person.email)).status).toBe(401);

    const renamed = await me("subject-a", `renamed-${person.email}`);
    expect((await renamed.json()).id).toBe(person.userId);
  }, 60_000);
});
