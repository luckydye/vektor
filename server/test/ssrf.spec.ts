import { afterAll, describe, expect, it, vi } from "vitest";
import { callOllama, ollamaChatUrl, proxyToOllama } from "#api/provider/ollama.ts";
import { buildIntegrationApiUrl } from "#api/routes/spaces/integration-proxy.ts";
import type { OAuthProviderConfiguration } from "#integrations/oauthProviders.ts";
import { assertEgressAllowed } from "#jobs/runtime/capabilities.ts";
import {
  isPrivateOrBlockedIp,
  resolvePublicUrl,
  SsrfError,
  type UrlValidator,
} from "#utils/ssrf.ts";
import { platform } from "./helpers/platform.ts";


describe("isPrivateOrBlockedIp", () => {
  it.each([
    "fd00::1",
    "fd12:3456:789a::1",
    "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fc00::1",
    "100.64.0.1",
    "100.127.255.254",
    "198.18.0.1",
    "224.0.0.1",
    "240.0.0.1",
  ])("blocks %s", (ip) => {
    expect(isPrivateOrBlockedIp(ip)).toBe(true);
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.5.4",
    "192.168.1.1",
    "169.254.169.254",
    "0.0.0.0",
    "0.0.0.1",
    "0.1.2.3",
    "::1",
    "::",
    "0:0:0:0:0:0:0:1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "::127.0.0.1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::1",
    "64:ff9b:1::1",
  ])("blocks %s", (ip) => {
    expect(isPrivateOrBlockedIp(ip)).toBe(true);
  });

  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "99.64.0.1",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    "::ffff:0:8.8.8.8",
    "64:ff9b::8.8.8.8",
  ])("allows %s", (ip) => {
    expect(isPrivateOrBlockedIp(ip)).toBe(false);
  });

  it("refuses anything that is not an IP at all", () => {
    expect(isPrivateOrBlockedIp("not-an-ip")).toBe(true);
    expect(isPrivateOrBlockedIp("")).toBe(true);
  });
});

describe("resolvePublicUrl", () => {
  it("reports nothing to pin for a literal-IP host", async () => {
    const validated = await resolvePublicUrl("http://93.184.216.34/media.mp3");
    expect(validated.url.hostname).toBe("93.184.216.34");
    expect(validated.addresses).toEqual([]);
  });

  it.each([
    "http://127.0.0.1:9099/secret",
    "http://localhost/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00::1]/secret",
    "http://[::ffff:127.0.0.1]/secret",
    "file:///etc/passwd",
  ])("refuses %s", async (url) => {
    await expect(resolvePublicUrl(url)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each([
    "http://[fd00::1]/secret",
    "http://[::1]/secret",
    "http://[::ffff:127.0.0.1]/secret",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
  ])("refuses %s by the denylist, not by a failed lookup", async (url) => {
    await expect(resolvePublicUrl(url)).rejects.toThrow("URL host is not allowed");
  });

  it("allows a public IPv6 literal, with nothing to pin", async () => {
    const validated = await resolvePublicUrl("http://[2606:4700:4700::1111]/media.mp3");
    expect(validated.addresses).toEqual([]);
  });
});


describe("platform fetch redirects", () => {
  it("refuses a redirect into loopback instead of following it", async () => {
    const calls: string[] = [];
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation(((
      input: string | URL | Request,
    ) => {
      calls.push(String(input));
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:9099/secret" },
        }),
      );
    }) as typeof fetch);

    try {
      await expect(
        platform.fetch("http://93.184.216.34/preview", { method: "GET" }),
      ).rejects.toBeInstanceOf(SsrfError);
    } finally {
      stub.mockRestore();
    }

    expect(calls).toEqual(["http://93.184.216.34/preview"]);
  });

  it("gives up after too many redirects", async () => {
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://93.184.216.34/loop" },
        }),
      )) as typeof fetch);

    try {
      await expect(
        platform.fetch("http://93.184.216.34/loop", { method: "GET" }),
      ).rejects.toThrow(/Too many redirects/);
    } finally {
      stub.mockRestore();
    }
  });
});

async function echoRequest(request: Request): Promise<Response> {
  return Response.json({
    method: request.method,
    authorization: request.headers.get("authorization"),
    cookie: request.headers.get("cookie"),
    contentType: request.headers.get("content-type"),
    body: await request.text(),
  });
}

function serveTestOrigin(
  routes: (request: Request, pathname: string) => Response | null,
) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/echo") return echoRequest(request);
      if (pathname === "/host") {
        return new Response(request.headers.get("host") ?? "", { status: 200 });
      }
      return routes(request, pathname) ?? new Response("no", { status: 404 });
    },
  });
}

const partner = serveTestOrigin(() => null);
const partnerOrigin = `http://127.0.0.1:${partner.port}`;

const upstream = serveTestOrigin((_request, pathname) => {
  const redirects: Record<string, [number, string]> = {
    "/start": [302, "/end"],
    "/off-limits": [302, "http://127.0.0.1:9099/secret"],
    "/moved": [302, "/echo"],
    "/see-other": [303, "/echo"],
    "/keeps-method": [307, "/echo"],
    "/to-partner": [302, `${partnerOrigin}/echo`],
  };
  const redirect = redirects[pathname];
  if (redirect) {
    return new Response(null, {
      status: redirect[0],
      headers: { location: redirect[1] },
    });
  }
  if (pathname === "/end") return new Response("arrived", { status: 200 });
  if (pathname === "/api/chat") {
    return Response.json({ message: { content: "from ollama" }, done_reason: "stop" });
  }
  return null;
});
const upstreamOrigin = `http://127.0.0.1:${upstream.port}`;

const vacant = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const vacantPort = vacant.port;
vacant.stop(true);

const allowUpstream: UrlValidator = async (raw) => {
  const url = new URL(raw);
  if (url.origin === upstreamOrigin || url.origin === partnerOrigin) {
    return { url, addresses: [] };
  }
  return await resolvePublicUrl(raw);
};

afterAll(() => {
  upstream.stop(true);
  partner.stop(true);
});

describe("platform fetch against a real upstream", () => {
  it("follows an allowed redirect and reports the final URL", async () => {
    const response = await platform.fetch(
      `${upstreamOrigin}/start`,
      { method: "GET" },
      allowUpstream,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("arrived");
    expect(response.url).toBe(`${upstreamOrigin}/end`);
    expect(response.redirected).toBe(true);
  });

  it("refuses a real redirect aimed at a private address", async () => {
    await expect(
      platform.fetch(`${upstreamOrigin}/off-limits`, { method: "GET" }, allowUpstream),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('hands the 3xx back untouched when the caller asks for redirect: "manual"', async () => {
    const response = await platform.fetch(
      `${upstreamOrigin}/start`,
      { method: "GET", redirect: "manual" },
      allowUpstream,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/end");
  });

  it('refuses the redirect outright for redirect: "error"', async () => {
    await expect(
      platform.fetch(
        `${upstreamOrigin}/start`,
        { method: "GET", redirect: "error" },
        allowUpstream,
      ),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it("connects to the validated address and keeps the original Host", async () => {
    const pinToUpstream: UrlValidator = async (raw) => ({
      url: new URL(raw),
      addresses: ["127.0.0.1"],
    });

    const response = await platform.fetch(
      `http://pinned.test:${upstream.port}/host`,
      { method: "GET" },
      pinToUpstream,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`pinned.test:${upstream.port}`);
    expect(response.url).toBe(`http://pinned.test:${upstream.port}/host`);
  });

  it("uses the validated address that connects, not just the first", async () => {
    const pinToTwo: UrlValidator = async (raw) => ({
      url: new URL(raw),
      addresses: ["127.0.0.2", "127.0.0.1"],
    });

    const response = await platform.fetch(
      `http://pinned.test:${upstream.port}/host`,
      { method: "GET" },
      pinToTwo,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`pinned.test:${upstream.port}`);
  });

  it("reports the transport error when no validated address connects", async () => {
    const pinToNothing: UrlValidator = async (raw) => ({
      url: new URL(raw),
      addresses: ["127.0.0.1", "127.0.0.1"],
    });

    await expect(
      platform.fetch(`http://pinned.test:${vacantPort}/host`, { method: "GET" }, pinToNothing),
    ).rejects.toThrow();
  });
});

describe("platform fetch redirect semantics", () => {
  it("keeps credentials on a same-origin redirect", async () => {
    const response = await platform.fetch(
      `${upstreamOrigin}/moved`,
      {
        method: "GET",
        headers: { Authorization: "Bearer secret-token", Cookie: "session=1" },
      },
      allowUpstream,
    );
    expect(await response.json()).toMatchObject({
      authorization: "Bearer secret-token",
      cookie: "session=1",
    });
  });

  it("drops credentials when the redirect leaves the origin", async () => {
    const response = await platform.fetch(
      `${upstreamOrigin}/to-partner`,
      {
        method: "GET",
        headers: { Authorization: "Bearer secret-token", Cookie: "session=1" },
      },
      allowUpstream,
    );
    expect(response.url).toBe(`${partnerOrigin}/echo`);
    expect(await response.json()).toMatchObject({
      authorization: null,
      cookie: null,
    });
  });

  it.each([
    ["302", "/moved"],
    ["303", "/see-other"],
  ])("turns a POST into a bodyless GET on %s", async (_status, path) => {
    const response = await platform.fetch(
      `${upstreamOrigin}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ charge: true }),
      },
      allowUpstream,
    );
    expect(await response.json()).toMatchObject({
      method: "GET",
      body: "",
      contentType: null,
    });
  });

  it("preserves the method and body on 307", async () => {
    const response = await platform.fetch(
      `${upstreamOrigin}/keeps-method`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ charge: true }),
      },
      allowUpstream,
    );
    expect(await response.json()).toMatchObject({
      method: "POST",
      body: JSON.stringify({ charge: true }),
      contentType: "application/json",
    });
  });
});


describe("job egress policy", () => {
  it.each([
    ["http://127.0.0.1:8080/api/v1/spaces", "127.0.0.1"],
    ["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
    ["http://[fd00::1]/", "fd00::1"],
    ["http://100.64.0.1/", "100.64.0.1"],
    ["http://198.18.0.1/", "198.18.0.1"],
    ["http://[::ffff:127.0.0.1]/", "::ffff:7f00:1"],
  ])("refuses %s", async (url, address) => {
    await expect(assertEgressAllowed(url)).rejects.toThrow(
      `resolves to the private address ${address}`,
    );
  });

  it("refuses localhost and non-HTTP schemes", async () => {
    await expect(assertEgressAllowed("http://localhost:8080/")).rejects.toThrow(
      "is not reachable from a job",
    );
    await expect(assertEgressAllowed("http://api.localhost/")).rejects.toThrow(
      "is not reachable from a job",
    );
    await expect(assertEgressAllowed("file:///etc/passwd")).rejects.toThrow(
      "unsupported protocol",
    );
  });

  it("allows a public literal IP with nothing to pin", async () => {
    await expect(assertEgressAllowed("http://93.184.216.34/x")).resolves.toEqual({
      url: new URL("http://93.184.216.34/x"),
      addresses: [],
    });
  });

  it("refuses a redirect from a public host into a private address", async () => {
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/iam/" },
        }),
      )) as typeof fetch);

    try {
      await expect(
        platform.fetch("http://93.184.216.34/x", { method: "GET" }, assertEgressAllowed),
      ).rejects.toThrow("resolves to the private address 169.254.169.254");
    } finally {
      stub.mockRestore();
    }
  });
});


async function withPrivateEgress<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE;
  process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE = "1";
  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE;
    } else {
      process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE = previous;
    }
  }
}

describe("ollamaChatUrl", () => {
  it.each([
    ["http://93.184.216.34:11434", "http://93.184.216.34:11434/api/chat"],
    ["http://93.184.216.34:11434/", "http://93.184.216.34:11434/api/chat"],
    ["http://93.184.216.34:11434///", "http://93.184.216.34:11434/api/chat"],
    ["http://93.184.216.34:11434?", "http://93.184.216.34:11434/api/chat"],
    ["http://93.184.216.34:11434/#", "http://93.184.216.34:11434/api/chat"],
    ["https://ollama.example.com/proxy", "https://ollama.example.com/proxy/api/chat"],
    ["https://ollama.example.com/proxy/", "https://ollama.example.com/proxy/api/chat"],
    [
      "http://[2606:4700:4700::1111]:11434",
      "http://[2606:4700:4700::1111]:11434/api/chat",
    ],
  ])("resolves %s to %s", (baseUrl, expected) => {
    expect(ollamaChatUrl(baseUrl)).toBe(expected);
  });

  it.each([
    "http://93.184.216.34/?x=1",
    "http://93.184.216.34/#frag",
    "http://user:pass@93.184.216.34",
    "ftp://93.184.216.34",
    "file:///etc/passwd",
    "127.0.0.1:11434",
    "",
  ])("refuses %j as a base URL", (baseUrl) => {
    expect(() => ollamaChatUrl(baseUrl)).toThrow(SsrfError);
  });
});

describe("AI provider base URL at fetch time", () => {
  const signal = () => new AbortController().signal;

  it.each([
    "http://127.0.0.1:9097",
    "http://169.254.169.254",
    "http://[fd00::1]:11434",
    "http://ollama.internal:11434",
  ])("refuses the stored private baseUrl %s before connecting", async (baseUrl) => {
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("upstream must not be reached");
    }) as typeof fetch);

    try {
      await expect(
        proxyToOllama(platform.fetch, baseUrl, "llama", { messages: [] }, signal()),
      ).rejects.toBeInstanceOf(SsrfError);
      expect(stub).not.toHaveBeenCalled();
    } finally {
      stub.mockRestore();
    }
  });

  it("refuses it on the agent path as well", async () => {
    await expect(
      callOllama({
        fetch: platform.fetch,
        provider: {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:9097",
          model: "llama",
        },
        messages: [],
        tools: [],
      }),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it("still calls a public baseUrl, at the resolved chat URL", async () => {
    const calls: string[] = [];
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation(((
      input: string | URL | Request,
    ) => {
      calls.push(String(input));
      return Promise.resolve(
        Response.json({ message: { content: "hello" }, done_reason: "stop" }),
      );
    }) as typeof fetch);

    try {
      const response = await proxyToOllama(
        platform.fetch,
        "http://93.184.216.34:11434/",
        "llama",
        { messages: [] },
        signal(),
      );
      expect(response.status).toBe(200);
      const completion = (await response.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(completion.choices[0]?.message.content).toBe("hello");
    } finally {
      stub.mockRestore();
    }

    expect(calls).toEqual(["http://93.184.216.34:11434/api/chat"]);
  });

  it("reaches a private baseUrl under the private-egress opt-in", async () => {
    const response = await withPrivateEgress(() =>
      proxyToOllama(platform.fetch, upstreamOrigin, "llama", { messages: [] }, signal()),
    );
    expect(response.status).toBe(200);
    const completion = (await response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(completion.choices[0]?.message.content).toBe("from ollama");
  });
});


function providerConfig(instanceUrl: string): OAuthProviderConfiguration {
  return {
    id: "youtrack",
    label: "YouTrack",
    clientId: "id",
    clientSecret: "secret",
    scopes: ["YouTrack"],
    authorizationUrl: `${instanceUrl}/oauth/authorize`,
    tokenUrl: `${instanceUrl}/oauth/token`,
    userInfoUrl: `${instanceUrl}/api/users/me`,
    redirectUri: null,
    registration: null,
    tokenParams: {},
    manageUrl: null,
    ai: null,
    instanceUrl,
    apiBasePath: null,
    authorizationParams: {},
    profile: { accountId: ["id"] },
  };
}

describe("buildIntegrationApiUrl", () => {
  const youtrack = providerConfig("https://youtrack.example.com");
  const gitlab: OAuthProviderConfiguration = {
    ...providerConfig("https://gitlab.example.com"),
    id: "gitlab",
    apiBasePath: "/api/v4",
  };

  it("resolves a plain path against the configured origin", () => {
    expect(buildIntegrationApiUrl(youtrack, "/api/issues").href).toBe(
      "https://youtrack.example.com/api/issues",
    );
    expect(buildIntegrationApiUrl(youtrack, "api/issues").href).toBe(
      "https://youtrack.example.com/api/issues",
    );
    expect(buildIntegrationApiUrl(gitlab, "/projects").href).toBe(
      "https://gitlab.example.com/api/v4/projects",
    );
  });

  it.each([
    "//evil.example/x",
    "/\\evil.example/x",
    "//evil.example",
    "/\t/evil.example/x",
    "/\n/evil.example/x",
    "https://evil.example/x",
    "http://evil.example/x",
  ])("refuses %j for every provider", (path) => {
    for (const [provider, config] of [
      ["youtrack", youtrack],
      ["gitlab", gitlab],
    ] as const) {
      let thrown: unknown;
      try {
        buildIntegrationApiUrl(config, path);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `${provider} accepted ${JSON.stringify(path)}`).toBeInstanceOf(
        Response,
      );
      expect((thrown as Response).status).toBe(400);
    }
  });

  it("still allows an absolute URL on the configured origin", () => {
    expect(
      buildIntegrationApiUrl(youtrack, "https://youtrack.example.com/api/issues").href,
    ).toBe("https://youtrack.example.com/api/issues");
  });

  it.each([
    "/../oauth/token",
    "/./../../admin",
    "/projects/../../secrets",
    "https://gitlab.example.com/oauth/token",
  ])("refuses %j, which escapes the provider's apiBasePath", (path) => {
    let thrown: unknown;
    try {
      buildIntegrationApiUrl(gitlab, path);
    } catch (error) {
      thrown = error;
    }
    expect(thrown, `gitlab accepted ${JSON.stringify(path)}`).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
  });

  it("resolves relative segments that stay inside apiBasePath", () => {
    expect(buildIntegrationApiUrl(gitlab, "/projects/1/../2").href).toBe(
      "https://gitlab.example.com/api/v4/projects/2",
    );
  });

  it("bases a provider with no instance URL on its userinfo origin", () => {
    const google: OAuthProviderConfiguration = {
      ...providerConfig("https://accounts.google.com"),
      id: "google",
      instanceUrl: null,
      userInfoUrl: "https://www.googleapis.com/oauth2/v3/userinfo",
      apiBasePath: "/calendar/v3",
    };

    expect(buildIntegrationApiUrl(google, "/users/me/calendarList").href).toBe(
      "https://www.googleapis.com/calendar/v3/users/me/calendarList",
    );
    expect(() => buildIntegrationApiUrl(google, "/../drive/v3/files")).toThrow();
  });
});
