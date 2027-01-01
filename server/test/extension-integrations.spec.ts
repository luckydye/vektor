import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionIntegration } from "#extensions/manifest.ts";
import { extractManifest } from "#extensions/manifest.ts";
import {
  buildOAuthAuthorizationUrl,
  fetchOAuthExternalUser,
  type OAuthProviderConfiguration,
  type OAuthProviderDefinition,
  resolveOAuthProviderConfiguration,
} from "#integrations/oauthProviders.ts";
import { createZipBuffer } from "#utils/zip.ts";

const gitlabIntegration: ExtensionIntegration = {
  id: "gitlab",
  label: "GitLab",
  defaultInstanceUrl: "https://gitlab.com",
  apiBasePath: "/api/v4",
  oauth: {
    authorizationUrl: "{instance}/oauth/authorize",
    tokenUrl: "{instance}/oauth/token",
    userInfoUrl: "{instance}/api/v4/user",
    scopes: ["api"],
    profile: { accountId: ["id"], username: ["username", "name"] },
  },
};

function definition(
  integration: ExtensionIntegration = gitlabIntegration,
): OAuthProviderDefinition {
  return { extensionId: "gitlab", integration, aiProvider: null };
}

function packageWith(manifest: Record<string, unknown>): Buffer {
  return createZipBuffer([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "dist/job.js", data: Buffer.from("output({})") },
  ]);
}

const baseManifest = {
  id: "gitlab",
  name: "GitLab",
  version: "1.0.0",
  entries: {},
};

describe("integration manifests", () => {
  it("accepts a complete declaration", () => {
    const manifest = extractManifest(
      packageWith({ ...baseManifest, integrations: [gitlabIntegration] }),
    );
    expect(manifest.integrations?.[0]?.id).toBe("gitlab");
  });

  it.each([
    ["a non-slug id", { ...gitlabIntegration, id: "Git Lab" }],
    ["a missing label", { ...gitlabIntegration, label: "" }],
    [
      "a missing token endpoint",
      { ...gitlabIntegration, oauth: { ...gitlabIntegration.oauth, tokenUrl: "" } },
    ],
    [
      "no profile mapping",
      {
        ...gitlabIntegration,
        oauth: { ...gitlabIntegration.oauth, profile: { accountId: [] } },
      },
    ],
    [
      "an authorization parameter that would disarm PKCE",
      {
        ...gitlabIntegration,
        oauth: {
          ...gitlabIntegration.oauth,
          authorizationParams: { code_challenge: "x" },
        },
      },
    ],
    [
      "an authorization parameter that would replace the state",
      {
        ...gitlabIntegration,
        oauth: { ...gitlabIntegration.oauth, authorizationParams: { State: "x" } },
      },
    ],
    [
      "a non-string authorization parameter",
      {
        ...gitlabIntegration,
        oauth: { ...gitlabIntegration.oauth, authorizationParams: { access_type: 1 } },
      },
    ],
  ])("refuses %s", (_case, integration) => {
    expect(() =>
      extractManifest(packageWith({ ...baseManifest, integrations: [integration] })),
    ).toThrow();
  });

  it("refuses an agent command naming a job that does not exist", () => {
    expect(() =>
      extractManifest(
        packageWith({
          ...baseManifest,
          integrations: [gitlabIntegration],
          agent: {
            commands: [{ name: "gitlab", jobId: "missing", integration: "gitlab" }],
          },
        }),
      ),
    ).toThrow(/missing/);
  });

  it("accepts an agent command backed by a declared job", () => {
    const manifest = extractManifest(
      packageWith({
        ...baseManifest,
        jobs: [{ id: "gitlab-command", name: "Command", entry: "dist/job.js" }],
        integrations: [gitlabIntegration],
        agent: {
          commands: [{ name: "gitlab", jobId: "gitlab-command", integration: "gitlab" }],
        },
      }),
    );
    expect(manifest.agent?.commands?.[0]?.name).toBe("gitlab");
  });
});

describe("resolveOAuthProviderConfiguration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reports the env vars an operator still has to set", () => {
    const resolved = resolveOAuthProviderConfiguration(definition());
    expect(resolved).toEqual({
      configured: false,
      missing: ["VEKTOR_OAUTH_GITLAB_CLIENT_ID", "VEKTOR_OAUTH_GITLAB_CLIENT_SECRET"],
    });
  });

  it("names the variable after the provider id, hyphens included", () => {
    const resolved = resolveOAuthProviderConfiguration(
      definition({ ...gitlabIntegration, id: "my-tracker" }),
    );
    expect(resolved.configured).toBe(false);
    expect(resolved.configured === false && resolved.missing).toContain(
      "VEKTOR_OAUTH_MY_TRACKER_CLIENT_ID",
    );
  });

  it("fills {instance} from the default when the operator sets no base URL", () => {
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_ID", "id");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_SECRET", "secret");

    const resolved = resolveOAuthProviderConfiguration(definition());
    expect(resolved.configured).toBe(true);
    if (!resolved.configured) return;
    expect(resolved.config.authorizationUrl).toBe("https://gitlab.com/oauth/authorize");
    expect(resolved.config.instanceUrl).toBe("https://gitlab.com");
    expect(resolved.config.scopes).toEqual(["api"]);
  });

  it("prefers the configured instance and scopes over the manifest's", () => {
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_ID", "id");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_SECRET", "secret");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_BASE_URL", "https://gitlab.example.com/");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_SCOPES", "api,read_user");

    const resolved = resolveOAuthProviderConfiguration(definition());
    expect(resolved.configured).toBe(true);
    if (!resolved.configured) return;
    expect(resolved.config.tokenUrl).toBe("https://gitlab.example.com/oauth/token");
    expect(resolved.config.scopes).toEqual(["api", "read_user"]);
  });

  it("requires a base URL when the manifest names no default", () => {
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_ID", "id");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_SECRET", "secret");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_BASE_URL", "");

    const resolved = resolveOAuthProviderConfiguration(
      definition({ ...gitlabIntegration, defaultInstanceUrl: undefined }),
    );
    expect(resolved).toEqual({
      configured: false,
      missing: ["VEKTOR_OAUTH_GITLAB_BASE_URL"],
    });
  });
});

describe("buildOAuthAuthorizationUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("carries the manifest's authorization parameters into the redirect", () => {
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_ID", "id");
    vi.stubEnv("VEKTOR_OAUTH_GITLAB_CLIENT_SECRET", "secret");

    const resolved = resolveOAuthProviderConfiguration(
      definition({
        ...gitlabIntegration,
        oauth: {
          ...gitlabIntegration.oauth,
          authorizationParams: { access_type: "offline", prompt: "consent" },
        },
      }),
    );
    expect(resolved.configured).toBe(true);
    if (!resolved.configured) return;

    const url = new URL(
      buildOAuthAuthorizationUrl({
        providerConfig: resolved.config,
        clientId: resolved.config.clientId,
        state: "state-value",
        codeChallenge: "challenge-value",
        redirectUri: "https://wiki.example.com/callback",
      }),
    );

    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("state-value");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-value");
  });
});

describe("fetchOAuthExternalUser", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const providerConfig: OAuthProviderConfiguration = {
    id: "gitlab",
    label: "GitLab",
    clientId: "id",
    clientSecret: "secret",
    scopes: ["api"],
    authorizationUrl: "https://gitlab.com/oauth/authorize",
    tokenUrl: "https://gitlab.com/oauth/token",
    userInfoUrl: "https://gitlab.com/api/v4/user",
    redirectUri: null,
    registration: null,
    tokenParams: {},
    manageUrl: null,
    ai: null,
    instanceUrl: "https://gitlab.com",
    apiBasePath: "/api/v4",
    authorizationParams: {},
    profile: { accountId: ["id", "ringId"], username: ["login", "name"] },
  };

  const tokenSet = {
    accessToken: "token",
    refreshToken: null,
    expiresAt: null,
    scope: null,
    idToken: null,
  };

  function externalUser(profile: Record<string, unknown>) {
    return fetchOAuthExternalUser(
      async () => Response.json(profile),
      providerConfig,
      tokenSet,
    );
  }

  it("maps the fields the manifest names, numbers included", async () => {
    await expect(externalUser({ id: 42, name: "Ada" })).resolves.toEqual({
      accountId: "42",
      username: "Ada",
    });
  });

  it("falls through to the next field in order", async () => {
    await expect(externalUser({ ringId: "ring-1", login: "ada" })).resolves.toEqual({
      accountId: "ring-1",
      username: "ada",
    });
  });

  it("fails when no field yields an account id", async () => {
    await expect(externalUser({ name: "Ada" })).rejects.toThrow(/missing id \/ ringId/);
  });
});
