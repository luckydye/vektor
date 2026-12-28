import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fallbackDocumentSlug, isPlaceholderDocumentSlug } from "#documents/types.ts";
import { spaceSlugRejection } from "#utils/reservedNames.ts";
import { slugify } from "#utils/slug.ts";
import { instancePaths, isInstancePath } from "#utils/spaceAddress.ts";

const WEB_ROUTES_FILE = path.resolve("src/web/routes.ts");
const PUBLIC_DIR = path.resolve("public");
const SERVER_FILE = path.resolve("src/server.ts");

describe("slugify", () => {
  it("folds diacritics instead of dropping them", () => {
    expect(slugify("Café")).toBe("cafe");
    expect(slugify("Über uns")).toBe("uber-uns");
    expect(slugify("Ärger")).toBe("arger");
    expect(slugify("Æther")).toBe("aether");
  });

  it("folds the Latin letters NFKD leaves alone", () => {
    expect(slugify("Straße")).toBe("strasse");
    expect(slugify("Œuvre")).toBe("oeuvre");
    expect(slugify("Smørrebrød")).toBe("smorrebrod");
    expect(slugify("Þingvellir")).toBe("thingvellir");
    expect(slugify("Łódź")).toBe("lodz");
  });

  it("keeps ordinary titles as they were", () => {
    expect(slugify("Getting Started")).toBe("getting-started");
    expect(slugify("  Trim -- me  ")).toBe("trim-me");
    expect(slugify("Q3/2026 Report")).toBe("q3-2026-report");
  });

  it("returns an empty slug for scripts with no ASCII fold", () => {
    for (const title of [
      "日本語のドキュメント",
      "Привет мир",
      "مرحبا",
      "한국어",
      "Ελλάδα",
    ]) {
      expect(slugify(title)).toBe("");
    }
    expect(slugify("-----")).toBe("");
    expect(slugify("💥🎉")).toBe("");
  });

  it("no longer suffixes reserved names itself", () => {
    expect(slugify("new")).toBe("new");
    expect(slugify("Docs")).toBe("docs");
  });
});

describe("instancePaths", () => {
  it("covers the slugs the audit found shadowed", () => {
    for (const slug of ["api", "docs", "login", "new", "404", "assets", ".well-known"]) {
      expect(isInstancePath(slug)).toBe(true);
    }
    expect(isInstancePath("favicon.ico")).toBe(true);
    expect(isInstancePath("robots.txt")).toBe(true);
  });

  it("matches regardless of case", () => {
    expect(isInstancePath("Docs")).toBe(true);
    expect(isInstancePath("LOGIN")).toBe(true);
  });

  it("leaves ordinary slugs alone", () => {
    expect(isInstancePath("engineering")).toBe(false);
    expect(isInstancePath("docs-team")).toBe(false);
  });

  it.each([
    ["src/server.ts", SERVER_FILE],
    ["src/web/routes.ts", WEB_ROUTES_FILE],
  ])("covers every top-level route %s registers", (name, file) => {
    const routes = [
      ...readFileSync(file, "utf8").matchAll(
        /\bapp\.(?:get|post|put|patch|delete|all|use)\(\s*"\/([^/"*:]+)/g,
      ),
    ].map(([, segment]) => segment);

    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(isInstancePath(route), `${name} owns /${route}`).toBe(true);
    }
  });

  it("covers every asset in public", () => {
    for (const entry of readdirSync(PUBLIC_DIR).filter((name) => !name.startsWith("."))) {
      expect(isInstancePath(entry), `public/${entry} is not reserved`).toBe(true);
    }
  });

  it("lists nothing twice", () => {
    expect(new Set(instancePaths).size).toBe(instancePaths.length);
  });
});

describe("spaceSlugRejection", () => {
  it("accepts a canonical slug", () => {
    expect(spaceSlugRejection("engineering")).toBeUndefined();
    expect(spaceSlugRejection("q3-2026")).toBeUndefined();
    expect(spaceSlugRejection("  spaced-out  ")).toBeUndefined();
  });

  it("rejects a slug the URL cannot carry", () => {
    expect(spaceSlugRejection("has spaces")).toMatch(/lowercase letters/);
    expect(spaceSlugRejection("a/b/c")).toMatch(/lowercase letters/);
    expect(spaceSlugRejection("UPPER💥")).toMatch(/lowercase letters/);
    expect(spaceSlugRejection("café")).toMatch(/lowercase letters/);
  });

  it("names the slug it would have stored", () => {
    expect(spaceSlugRejection("my-team-")).toMatch(/try "my-team"/);
    expect(spaceSlugRejection("my--team")).toMatch(/try "my-team"/);
    expect(spaceSlugRejection("Café Wien")).toMatch(/try "cafe-wien"/);
  });

  it("rejects a slug with nothing sluggable in it", () => {
    expect(spaceSlugRejection("日本語")).toMatch(/3 to 63/);
    expect(spaceSlugRejection("-----")).toMatch(/3 to 63/);
    expect(spaceSlugRejection("")).toMatch(/3 to 63/);
  });

  it("rejects a slug that is too short or too long", () => {
    expect(spaceSlugRejection("ab")).toMatch(/3 to 63/);
    expect(spaceSlugRejection("abc")).toBeUndefined();
    expect(spaceSlugRejection("a".repeat(63))).toBeUndefined();
    expect(spaceSlugRejection("a".repeat(64))).toMatch(/3 to 63/);
  });

  it("rejects a reserved slug by name", () => {
    expect(spaceSlugRejection("docs")).toMatch(/"docs" is reserved/);
    expect(spaceSlugRejection("login")).toMatch(/reserved/);
    expect(spaceSlugRejection("api")).toMatch(/reserved/);
  });

  it("canonicalizes case rather than rejecting it", () => {
    expect(spaceSlugRejection("Engineering")).toBeUndefined();
  });
});

describe("isPlaceholderDocumentSlug", () => {
  it("counts a generated fallback slug, so a real title can replace it", () => {
    expect(isPlaceholderDocumentSlug(fallbackDocumentSlug("doc_ffff1a2b3c4d"))).toBe(
      true,
    );
    expect(isPlaceholderDocumentSlug("document-12345678")).toBe(true);
    expect(isPlaceholderDocumentSlug("document-1a2b3c4d-2")).toBe(true);
  });

  it("still counts the placeholder titles", () => {
    expect(isPlaceholderDocumentSlug("untitled-document")).toBe(true);
    expect(isPlaceholderDocumentSlug("untitled-canvas-3")).toBe(true);
  });

  it("leaves a slug somebody's title produced alone", () => {
    expect(isPlaceholderDocumentSlug("meeting-notes")).toBe(false);
    expect(isPlaceholderDocumentSlug("document-notes")).toBe(false);
    expect(isPlaceholderDocumentSlug("documents")).toBe(false);
  });
});
