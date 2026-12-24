import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCANNED_DIRS = [
  "src/api",
  "src/agent",
  "src/ai",
  "../packages/agent/src",
  "src/jobs",
  "src/integrations",
  "src/services",
  "src/utils",
];

const ALLOWED: Record<string, { calls: number; why: string }> = {
  "src/services/bun/fetch.ts": {
    calls: 2,
    why: "the guarded fetch's connection on Bun: the plain and the pinned call, after validation",
  },
  "src/services/cloudflare/index.ts": {
    calls: 1,
    why: "the guarded fetch's connection on Cloudflare, after validation",
  },
  "src/services/cloudflare/spaceObject.ts": {
    calls: 1,
    why: "not a call: the method that answers an object's requests",
  },

  "src/integrations/providerFetch.ts": { calls: 1, why: "the injected SafeFetch" },
  "../packages/agent/src/providers/ollama.ts": {
    calls: 1,
    why: "the fetch the host passes in",
  },
  "../packages/agent/src/providers/anthropic.ts": {
    calls: 1,
    why: "the fetch the host passes in",
  },
  "../packages/agent/src/providers/openai.ts": {
    calls: 1,
    why: "the fetch the host passes in",
  },
  "../packages/agent/src/workspace/javascript.ts": {
    calls: 1,
    why: "the fetch the host passes in",
  },
  "../packages/agent/src/workspace/fetch.ts": {
    calls: 1,
    why: "the fetch the host passes in",
  },

  "src/integrations/oauthProviders.ts": {
    calls: 3,
    why: "OAuth token and userinfo endpoints from the provider config",
  },
  "src/agent/tools/webSearch.ts": { calls: 1, why: "the fixed Exa MCP endpoint" },
  "src/integrations/discordAttachments.ts": { calls: 1, why: "the injected SafeFetch" },
  "src/agent/tools/generateImage.ts": {
    calls: 1,
    why: "the image provider the operator configured or the user connected, with redirect: manual",
  },
  "src/integrations/discordBot.ts": {
    calls: 1,
    why: "the fixed Discord API; attachment downloads use services.fetch",
  },

  "src/agent/toolkit/api.ts": { calls: 1, why: "own API by configured apiUrl" },
  "src/agent/canvas/lineStream.ts": { calls: 1, why: "own API by configured apiUrl" },
  "src/jobs/runtime/capabilities.ts": {
    calls: 2,
    why: "own API for the space and job-token capabilities; the job `fetch` capability uses services.fetch",
  },
  "../packages/agent/src/acp/httpClient.ts": {
    calls: 1,
    why: "own API, /api/v1/chat/acp, by the url the caller passes in",
  },

  "src/api/ApiClient.ts": { calls: 7, why: "browser-side client for our own API" },
};

const MUST_USE_SAFE_FETCH = [
  "src/api/routes/proxy-media.ts",
  "src/api/routes/spaces/document-canvas-render.ts",
  "src/api/routes/spaces/integration-proxy.ts",
  "src/integrations/providerFetch.ts",
  "src/api/routes/url-metadata.ts",
];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...sourceFiles(path));
    else if (path.endsWith(".ts") && !path.endsWith(".d.ts")) found.push(path);
  }
  return found;
}

function countBareFetches(path: string): number {
  const source = readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const direct = source.match(/(?<![\w.$])fetch\s*\(/g) ?? [];
  const viaGlobal = source.match(/(?:globalThis|window)\s*\.\s*fetch\s*\(/g) ?? [];
  return direct.length + viaGlobal.length;
}

describe("server-side fetch call sites", () => {
  const counted = new Map<string, number>();
  for (const dir of SCANNED_DIRS) {
    for (const file of sourceFiles(dir)) {
      const calls = countBareFetches(file);
      if (calls > 0) counted.set(file, calls);
    }
  }

  it("has no bare fetch that is not accounted for", () => {
    const unlisted = [...counted.keys()].filter((file) => !(file in ALLOWED));
    expect(unlisted).toEqual([]);
  });

  it("has no new bare fetch in a file that already had one", () => {
    const changed = [...counted.entries()]
      .filter(([file]) => file in ALLOWED)
      .filter(([file, calls]) => calls !== ALLOWED[file].calls)
      .map(
        ([file, calls]) =>
          `${file}: ${ALLOWED[file].calls} accounted for, found ${calls}`,
      );
    expect(changed).toEqual([]);
  });

  it("keeps the inventory free of entries that no longer exist", () => {
    const stale = Object.keys(ALLOWED).filter((file) => !counted.has(file));
    expect(stale).toEqual([]);
  });

  it.each(MUST_USE_SAFE_FETCH)("%s fetches only through the guarded fetch", (file) => {
    expect(readFileSync(file, "utf8")).toMatch(/services\.fetch\(|[fF]etch: SafeFetch/);
    expect(countBareFetches(file)).toBe(ALLOWED[file]?.calls ?? 0);
  });
});
