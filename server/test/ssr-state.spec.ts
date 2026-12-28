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
});
