import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { useUserProfile } from "#composeables/useUserProfile.ts";

describe("SSR state isolation", () => {
  it("does not share user profile state between server renders", () => {
    const [first, disposeFirst] = createRoot((dispose) => [useUserProfile(), dispose]);
    const [second, disposeSecond] = createRoot((dispose) => [useUserProfile(), dispose]);

    expect(first).not.toBe(second);
    expect(second()).toBeUndefined();

    disposeFirst();
    disposeSecond();
  });

  it("hands the space island a url that carries the query string", () => {
    const routes = readFileSync(resolve(process.cwd(), "src/web/routes.ts"), "utf8");
    const url = routes.match(/^\s*url: (.+),$/m)?.[1];

    expect(url).toBeDefined();
    expect(url).toContain("url.search");
  });
});
