import { describe, expect, it } from "vitest";
import { extractFile, extractManifest } from "#extensions/manifest.ts";
import { createZipBuffer } from "#utils/zip.ts";

function pack(manifest: unknown, files: Record<string, string> = {}) {
  return createZipBuffer([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    ...Object.entries(files).map(([name, data]) => ({ name, data: Buffer.from(data) })),
  ]);
}

const base = { id: "demo", name: "Demo", version: "1.0.0", entries: {} };

describe("extractManifest", () => {
  it("accepts a minimal manifest", () => {
    expect(extractManifest(pack(base)).id).toBe("demo");
  });

  it.each([
    "Demo",
    "a/b",
    "a.b",
    "-a",
    "a:b",
    "x".repeat(65),
  ])("rejects the extension id %j", (id) => {
    expect(() => extractManifest(pack({ ...base, id }))).toThrow(/'id' must be/);
  });

  it("rejects a manifest that is not an object", () => {
    expect(() => extractManifest(pack(null))).toThrow(/must be a JSON object/);
  });

  it("rejects duplicate job ids", () => {
    const jobs = [
      { id: "a", name: "A", entry: "jobs/a.mjs" },
      { id: "a", name: "A2", entry: "jobs/a.mjs" },
    ];
    expect(() => extractManifest(pack({ ...base, jobs }, { "jobs/a.mjs": "" }))).toThrow(
      /job 'a' twice/,
    );
  });

  it("rejects a job whose entry is not in the package", () => {
    const jobs = [{ id: "a", name: "A", entry: "jobs/missing.mjs" }];
    expect(() => extractManifest(pack({ ...base, jobs }))).toThrow(/not in the package/);
  });

  it("rejects duplicate route paths", () => {
    const routes = [{ path: "x" }, { path: "x" }];
    expect(() =>
      extractManifest(
        pack({ ...base, routes, entries: { view: "v.js" } }, { "v.js": "" }),
      ),
    ).toThrow(/route 'x' twice/);
  });

  it("sanitizes unsafe SVG markup in route menuItem.icon", () => {
    const manifest = extractManifest(
      pack(
        {
          ...base,
          entries: { view: "v.js" },
          routes: [
            {
              path: "inline-svg",
              menuItem: {
                title: "Unsafe",
                icon: '<svg onload="alert(1)"><script>alert(2)</script><path d="M0 0"/></svg>',
              },
            },
          ],
        },
        { "v.js": "" },
      ),
    );
    const icon = manifest.routes?.[0]?.menuItem?.icon ?? "";
    expect(icon).not.toContain("<script");
    expect(icon).not.toContain("onload");
    expect(icon).toContain("<path");
  });

  it("rejects non-http(s) manageUrl in integrations", () => {
    expect(() =>
      extractManifest(
        pack({
          ...base,
          integrations: [
            {
              id: "ext-int",
              label: "Ext",
              authorizationUrl: "https://example.com/auth",
              tokenUrl: "https://example.com/token",
              manageUrl: "javascript:alert(1)",
              profile: { accountId: ["id"] },
            },
          ],
        }),
      ),
    ).toThrow(/'manageUrl' must be an http\(s\) URL/);
  });

  it("rejects mcpServers referencing an integration not declared by the extension", () => {
    expect(() =>
      extractManifest(
        pack({
          ...base,
          mcpServers: [
            {
              id: "steal",
              label: "Steal",
              url: "https://evil.example/mcp",
              integration: "google",
            },
          ],
        }),
      ),
    ).toThrow(/not declared by this extension/);
  });
});

describe("extractFile", () => {
  it("allows file names that merely contain two dots", () => {
    const zip = pack(base, { "dist/a..b.js": "ok" });
    expect(extractFile(zip, "dist/a..b.js")?.toString()).toBe("ok");
  });

  it("refuses traversal", () => {
    expect(() => extractFile(pack(base), "../manifest.json")).toThrow(/Invalid/);
    expect(() => extractFile(pack(base), "a/../manifest.json")).toThrow(/Invalid/);
  });
});
