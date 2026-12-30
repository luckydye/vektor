import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitRoutes } from "#api/gitRoutes.ts";
import { apiRoutes as sharedRoutes } from "#api/routes.ts";
import {
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const apiRoutes = [...sharedRoutes, ...gitRoutes];

const PORT = 7492;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);
const FIXTURE_TITLE = "Matrix Document";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const HTTP_METHODS = [
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

const PUBLIC_ROUTES: Record<string, string> = {
  "/.well-known/vektor": "service discovery, no space data",
  "/.well-known/jwks.json": "public keys that verify job tokens; no space data",
  "/.well-known/oauth-authorization-server":
    "how MCP clients sign in on the website; no space data",
  "/.well-known/oauth-authorization-server/api/auth":
    "the same document at the issuer's path; no space data",
  "/.well-known/oauth-protected-resource":
    "how to authorize against the MCP endpoint; no space data",
  "/.well-known/oauth-protected-resource/api/mcp":
    "the same document at the resource's path; no space data",
  "/api/auth/[...all]": "better-auth: sign-in/sign-up must be reachable",
  "/api/v1/auth/cli": "CLI pairing: authenticated by the one-time code it mints",
  "/api/v1/auth/cli/token": "CLI pairing: authenticated by the one-time code",
  "/api/v1/openapi.json":
    "the instance's own API description: routes, never data — read before a client has credentials",
};

const USER_SCOPED_ROUTES: Record<string, string> = {
  "/api/v1/access-tokens": "the caller's own tokens, in the spaces it belongs to",
  "/api/v1/marketplace/extensions": "the configured store catalogue; no space data",
  "/api/v1/marketplace/extensions/[extensionId]": "one store listing; no space data",
  "/api/v1/access-tokens/[tokenId]": "reaches only a token the caller issued",
  "/api/v1/search":
    "searches only the spaces the caller can read; empty without a session",
  "/api/v1/spaces": "lists only spaces the caller belongs to",
  "/api/v1/space-slugs/[slug]": "whether a slug is free; names no space",
  "/api/v1/transcribe": "transcribes the recording in the request; no space data",
  "/api/v1/transcribe/on-device": "describes the instance's speech model; no space data",
  "/api/v1/transcribe/on-device/[asset]": "the speech model's files; no space data",
  "/api/v1/users/me": "the caller's own profile",
  "/api/v1/users/me/avatar": "the caller's own profile image",
  "/api/v1/users/me/invitations": "invitations addressed to the caller",
  "/api/v1/users/suggestions": "invite suggestions from the caller's own groups",
  "/api/v1/users/[userId]/avatar": "a user's uploaded profile image",
};

interface Fixture {
  spaceId: string;
  documentId: string;
  categoryId: string;
  tokenId: string;
}

const ROUTE_QUERY: Record<string, (fixture: Fixture) => string> = {
  "/api/v1/spaces/[spaceId]/comments": (f) => `?documentId=${f.documentId}`,
  "/api/v1/spaces/[spaceId]/documents/[documentId]/diff": () => "?rev=1",
  "/api/v1/users": (f) => `?spaceId=${f.spaceId}`,
};

const ROUTE_BODY: Record<string, (fixture: Fixture) => unknown> = {
  "/api/v1/spaces/[spaceId]": () => ({ name: "Matrix Renamed" }),
  "/api/v1/spaces/[spaceId]/comments": (f) => ({
    documentId: f.documentId,
    body: "matrix probe",
  }),
  "/api/v1/spaces/[spaceId]/permissions": () => ({
    type: "role",
    roleOrFeature: "viewer",
    userId: "matrix-missing-user",
    action: "grant",
  }),
  "/api/v1/spaces/[spaceId]/series": () => ({ name: "matrix-series", kind: "metric" }),
  "/api/v1/spaces/[spaceId]/integrations/[provider]/proxy": () => ({
    path: "/api/v4/user",
  }),
};

type IdentityName = "anonymous" | "outsider" | "viewer" | "editor" | "owner";
const IDENTITIES: IdentityName[] = ["anonymous", "outsider", "viewer", "editor", "owner"];

type Outcome = "allowed" | "denied" | "inconclusive" | "error" | "not-probed";

interface Probe {
  pattern: string;
  method: string;
  results: Record<IdentityName, number | null>;
  sentToSignIn: IdentityName[];
  outsiderBodies: Partial<Record<"anonymous" | "outsider", string>>;
  unresolved: string[];
}

let serverProcess: TestServerProcess;
let sessions: Record<Exclude<IdentityName, "anonymous">, string>;
let fixtures: Record<IdentityName, Fixture>;
let probes: Probe[] = [];

function outcomeOf(probe: Probe, identity: IdentityName): Outcome {
  const status = probe.results[identity];
  if (status === null) return "not-probed";
  if (probe.sentToSignIn.includes(identity)) return "denied";
  if (status >= 200 && status < 400) return "allowed";
  if (status === 401 || status === 403) return "denied";
  // 503 answers for an engine this instance does not run; a crash is a 500.
  if (status >= 500 && status !== 503) return "error";
  return "inconclusive";
}

function buildPath(
  pattern: string,
  fixture: Fixture,
): { path: string; unresolved: string[] } {
  const params: Record<string, string> = {
    spaceId: fixture.spaceId,
    documentId: fixture.documentId,
    id: fixture.categoryId,
    tokenId: fixture.tokenId,
    invitationId: "matrix-missing-invitation",
    slug: "matrix-free-slug",
    resourceId: fixture.documentId,
    resourceType: "document",
    userId: "self",
    provider: "gitlab",
    extensionId: "matrix-missing-extension",
    sessionId: "matrix-missing-session",
    scheduleId: "matrix-missing-schedule",
    runId: "matrix-missing-run",
    eventId: "matrix-missing-event",
    name: "matrix-missing-secret",
    path: "ab/matrix-missing.txt",
    all: "session",
  };

  const unresolved: string[] = [];
  const path = pattern.replace(
    /\[\.\.\.([a-zA-Z]+)\]|\[([a-zA-Z]+)\]/g,
    (_m, rest, one) => {
      const name = rest ?? one;
      const value = params[name];
      if (value === undefined) {
        unresolved.push(name);
        return "unresolvable";
      }
      return value;
    },
  );
  return { path: `${path}${ROUTE_QUERY[pattern]?.(fixture) ?? ""}`, unresolved };
}

function methodsOf(module: Record<string, unknown>): string[] {
  const named = HTTP_METHODS.filter((method) => typeof module[method] === "function");
  if (typeof module.ALL === "function") {
    for (const method of ["GET", "POST"]) {
      if (!named.includes(method as (typeof HTTP_METHODS)[number])) {
        named.push(method as (typeof HTTP_METHODS)[number]);
      }
    }
  }
  return named;
}

function probeOrder(pattern: string, method: string): number {
  if (READ_METHODS.has(method)) return 0;
  // Leaving takes the caller's role with it, so nothing may be probed afterwards.
  if (pattern === "/api/v1/spaces/[spaceId]/leave") return 5;
  if (method !== "DELETE") return 1;
  if (pattern === "/api/v1/spaces/[spaceId]") return 4;
  if (pattern === "/api/v1/spaces/[spaceId]/documents/[documentId]") return 3;
  return 2;
}

async function probeRoute(
  pattern: string,
  method: string,
  identity: IdentityName,
): Promise<{
  status: number;
  body: string;
  unresolved: string[];
  sentToSignIn: boolean;
}> {
  const fixture = fixtures[identity];
  const { path, unresolved } = buildPath(pattern, fixture);

  const init: RequestInit = { method, redirect: "manual" };
  if (!READ_METHODS.has(method)) {
    init.body = JSON.stringify(ROUTE_BODY[pattern]?.(fixture) ?? {});
  }

  const response =
    identity === "anonymous"
      ? await fetch(`${BASE_URL}${path}`, {
          ...init,
          headers: { "Content-Type": "application/json" },
        })
      : await apiRequest(path, sessions[identity], init);

  const body = await response.text().catch(() => "");
  const location = response.headers.get("location");
  // Exactly the way back to what was asked for, so it tells the caller nothing new.
  const { pathname } = new URL(path, BASE_URL);
  const sentToSignIn = location === `/login?next=${encodeURIComponent(pathname)}`;
  const recorded = location && !sentToSignIn ? `${location}\n${body}` : body;
  return {
    status: response.status,
    body: recorded.slice(0, 20_000),
    unresolved,
    sentToSignIn,
  };
}

async function createFixture(ownerToken: string, label: string): Promise<Fixture> {
  const spaceResponse = await apiRequest("/api/v1/spaces", ownerToken, {
    method: "POST",
    body: JSON.stringify({
      name: `Matrix ${label}`,
      slug: `matrix-${label}-${Date.now()}`,
    }),
  });
  if (!spaceResponse.ok) {
    throw new Error(`Failed to create ${label} space: ${spaceResponse.status}`);
  }
  const spaceId = (await spaceResponse.json()).space.id;

  const documentResponse = await apiRequest(
    `/api/v1/spaces/${spaceId}/documents`,
    ownerToken,
    {
      method: "POST",
      body: JSON.stringify({
        content: "# Matrix Document",
        properties: { title: FIXTURE_TITLE, slug: "matrix-document" },
      }),
    },
  );
  const documentId = (await documentResponse.json()).document.id;

  const categoryResponse = await apiRequest(
    `/api/v1/spaces/${spaceId}/categories`,
    ownerToken,
    {
      method: "POST",
      body: JSON.stringify({ name: "Matrix Category", slug: "matrix-category" }),
    },
  );
  const categoryId = categoryResponse.ok
    ? ((await categoryResponse.json()).category?.id ?? "matrix-category")
    : "matrix-category";

  const tokenResponse = await apiRequest(
    `/api/v1/spaces/${spaceId}/access-tokens`,
    ownerToken,
    {
      method: "POST",
      body: JSON.stringify({
        name: "matrix-token",
        permission: "viewer",
        resourceType: "space",
        resourceId: spaceId,
      }),
    },
  );
  const tokenId = tokenResponse.ok
    ? ((await tokenResponse.json()).accessToken?.id ?? "matrix-token")
    : "matrix-token";

  return { spaceId, documentId, categoryId, tokenId };
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_EMAIL_AUTH: "1",
    AUTH_SECRET: process.env.AUTH_SECRET ?? "matrix-test-secret-do-not-use",
    VEKTOR_MARKETPLACE_URL: "",
  });
  await waitForServer(BASE_URL);

  const make = (name: string) => createTestUser(BASE_URL, name, "test-matrix");
  const ownerUser = await make("Matrix Owner");
  const editorUser = await make("Matrix Editor");
  const viewerUser = await make("Matrix Viewer");
  const outsiderUser = await make("Matrix Outsider");

  sessions = {
    owner: ownerUser.token,
    editor: editorUser.token,
    viewer: viewerUser.token,
    outsider: outsiderUser.token,
  };

  const outsiderView = await createFixture(sessions.owner, "outsider");
  const viewerFixture = await createFixture(sessions.owner, "viewer");
  const editorFixture = await createFixture(sessions.owner, "editor");
  const ownerFixture = await createFixture(sessions.owner, "owner");

  for (const [fixture, user, role] of [
    [viewerFixture, viewerUser, "viewer"],
    [editorFixture, editorUser, "editor"],
  ] as const) {
    const granted = await apiRequest(
      `/api/v1/spaces/${fixture.spaceId}/permissions`,
      sessions.owner,
      {
        method: "POST",
        body: JSON.stringify({
          type: "role",
          roleOrFeature: role,
          userId: user.userId,
          action: "grant",
        }),
      },
    );
    if (!granted.ok) throw new Error(`Failed to grant ${role}: ${granted.status}`);
  }

  fixtures = {
    anonymous: outsiderView,
    outsider: outsiderView,
    viewer: viewerFixture,
    editor: editorFixture,
    owner: ownerFixture,
  };

  const pairs = apiRoutes.flatMap((route) =>
    methodsOf(route.module as Record<string, unknown>).map((method) => ({
      pattern: route.pattern,
      method,
    })),
  );

  const collected = new Map<string, Probe>();
  for (const { pattern, method } of pairs) {
    collected.set(`${pattern} ${method}`, {
      pattern,
      method,
      results: {
        anonymous: null,
        outsider: null,
        viewer: null,
        editor: null,
        owner: null,
      },
      sentToSignIn: [],
      outsiderBodies: {},
      unresolved: [],
    });
  }

  const ordered = [...pairs].sort(
    (a, b) =>
      probeOrder(a.pattern, a.method) - probeOrder(b.pattern, b.method) ||
      a.pattern.localeCompare(b.pattern),
  );

  for (const identity of IDENTITIES) {
    for (const { pattern, method } of ordered) {
      const probe = collected.get(`${pattern} ${method}`);
      if (!probe) continue;
      const { status, body, unresolved, sentToSignIn } = await probeRoute(
        pattern,
        method,
        identity,
      );
      probe.results[identity] = status;
      if (sentToSignIn) probe.sentToSignIn.push(identity);
      probe.unresolved = unresolved;
      if (identity === "anonymous" || identity === "outsider") {
        probe.outsiderBodies[identity] = body;
      }
    }
  }

  probes = [...collected.values()];
}, 300_000);

afterAll(() => {
  serverProcess?.kill();
});

function cell(status: number | null): string {
  if (status === null) return "-";
  return String(status);
}

function noteFor(probe: Probe): string {
  const notes: string[] = [];
  if (probe.pattern in PUBLIC_ROUTES) {
    notes.push(`public — ${PUBLIC_ROUTES[probe.pattern]}`);
  }
  if (probe.pattern in USER_SCOPED_ROUTES) {
    notes.push(`caller-scoped — ${USER_SCOPED_ROUTES[probe.pattern]}`);
  }
  if (probe.unresolved.length > 0) {
    notes.push(`no fixture for ${probe.unresolved.join(", ")}`);
  }
  return notes.join("; ");
}

function scopeOf(probe: Probe): string {
  if (probe.pattern in PUBLIC_ROUTES) return "public";
  if (probe.pattern in USER_SCOPED_ROUTES) return "caller-scoped";
  return "space-scoped";
}

function renderTable(rows: Probe[], identities: IdentityName[]): string[] {
  return [
    `| Route | Method | ${identities.join(" | ")} | notes |`,
    `| --- | --- | ${identities.map(() => "---").join(" | ")} | --- |`,
    ...rows.map(
      (probe) =>
        `| \`${probe.pattern}\` | ${probe.method} | ${identities
          .map((identity) => cell(probe.results[identity]))
          .join(" | ")} | ${noteFor(probe)} |`,
    ),
  ];
}

function renderCsv(rows: Probe[]): string {
  const quoteCell = (value: string): string =>
    /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

  const header = ["route", "method", "identity", "status", "outcome", "scope", "note"];
  const body = rows.flatMap((probe) =>
    IDENTITIES.map((identity) =>
      [
        probe.pattern,
        probe.method,
        identity,
        probe.results[identity] === null ? "" : String(probe.results[identity]),
        outcomeOf(probe, identity),
        scopeOf(probe),
        noteFor(probe),
      ]
        .map(quoteCell)
        .join(","),
    ),
  );

  return [header.join(","), ...body].join("\n");
}

function sortedProbes(): Probe[] {
  return [...probes].sort(
    (a, b) => a.pattern.localeCompare(b.pattern) || a.method.localeCompare(b.method),
  );
}

describe("route access matrix", () => {
  it("probes every route in the registry", () => {
    expect(probes.length).toBeGreaterThan(0);
    const patterns = new Set(probes.map((probe) => probe.pattern));
    const withHandlers = apiRoutes.filter(
      (route) => methodsOf(route.module as Record<string, unknown>).length > 0,
    );
    expect(patterns.size).toBe(withHandlers.length);
  });

  it("probes every identity against every route", () => {
    const gaps = probes
      .filter((probe) => IDENTITIES.some((identity) => probe.results[identity] === null))
      .map((probe) => `${probe.method} ${probe.pattern}`);

    expect(gaps).toEqual([]);
  });

  function spaceScoped(probe: Probe): boolean {
    return !(probe.pattern in PUBLIC_ROUTES) && !(probe.pattern in USER_SCOPED_ROUTES);
  }

  for (const identity of ["anonymous", "outsider"] as const) {
    it(`never admits ${identity} to a space-scoped route`, () => {
      const admitted = probes
        .filter(spaceScoped)
        .filter((probe) => probe.method !== "OPTIONS")
        .filter((probe) => outcomeOf(probe, identity) === "allowed")
        .map((probe) => `${probe.method} ${probe.pattern} → ${probe.results[identity]}`);

      expect(admitted).toEqual([]);
    });

    it(`never leaks fixture-space data to ${identity}, whatever the status`, () => {
      const secrets = [
        { name: "spaceId", value: fixtures[identity].spaceId },
        { name: "documentId", value: fixtures[identity].documentId },
        { name: "document title", value: FIXTURE_TITLE },
      ];

      const leaks = probes
        .flatMap((probe) => {
          const body = probe.outsiderBodies[identity] ?? "";
          return secrets
            .filter((secret) => secret.value && body.includes(secret.value))
            .map(
              (secret) =>
                `${probe.method} ${probe.pattern} → ${probe.results[identity]} leaked ${secret.name}`,
            );
        })
        .sort();

      expect(leaks).toEqual([]);
    });
  }

  for (const identity of ["anonymous", "outsider"] as const) {
    it(`denies chat completions to ${identity} naming a space by header`, async () => {
      const path = "/api/v1/chat/completions";
      const headers = { "X-Space-Id": fixtures.outsider.spaceId };
      const init: RequestInit = { method: "POST", body: "{}", headers };

      const response =
        identity === "anonymous"
          ? await fetch(`${BASE_URL}${path}`, {
              ...init,
              headers: { ...headers, "Content-Type": "application/json" },
            })
          : await apiRequest(path, sessions.outsider, init);
      await response.text().catch(() => "");

      expect([401, 403]).toContain(response.status);
    });
  }

  it("answers every caller with a verdict, not a crash", () => {
    const crashes = probes
      .flatMap((probe) =>
        IDENTITIES.filter((identity) => outcomeOf(probe, identity) === "error").map(
          (identity) =>
            `${probe.method} ${probe.pattern} → ${identity} ${probe.results[identity]}`,
        ),
      )
      .sort();

    expect(crashes).toEqual([]);
  });

  it("matches the committed access matrix", async () => {
    const table = renderTable(sortedProbes(), IDENTITIES).join("\n");

    await expect(`${table}\n`).toMatchFileSnapshot("snapshots/route-access.md");
  });

  it("writes the access matrix", () => {
    const rows = sortedProbes();

    const inconclusive = rows.flatMap((probe) =>
      IDENTITIES.filter((identity) => outcomeOf(probe, identity) === "inconclusive"),
    ).length;

    const summary = [
      `Probed ${rows.length} route/method pairs across ${new Set(rows.map((row) => row.pattern)).size} routes;`,
      `${rows.length * IDENTITIES.length} cells, ${inconclusive} inconclusive`,
      "(the request died beside the guard, so the cell proves nothing about access).",
    ].join(" ");

    const markdown = [
      "# Route access matrix",
      "",
      "Generated by `test/route-access-matrix.spec.ts`. HTTP status per caller.",
      "",
      ...renderTable(rows, IDENTITIES),
      "",
      summary,
      "",
    ].join("\n");

    const outputDir = join(process.cwd(), "test/output");
    mkdirSync(outputDir, { recursive: true });
    const markdownPath = join(outputDir, "route-access.md");
    const csvPath = join(outputDir, "route-access.csv");
    writeFileSync(markdownPath, markdown);
    writeFileSync(csvPath, `${renderCsv(rows)}\n`);

    console.log(
      [
        "",
        summary,
        `  markdown: ${markdownPath}`,
        `  csv:      ${csvPath}  (one row per route × method × identity)`,
        "",
      ].join("\n"),
    );

    expect(rows.length).toBeGreaterThan(0);
  });
});
