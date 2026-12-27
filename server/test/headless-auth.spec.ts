import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7593;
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
    VEKTOR_IN_MEMORY_DB: "1",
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
