import { expect, it, vi } from "vitest";
import { KIT_ELEMENTS } from "#extensions/app/kitElements.ts";

it("the check of app drafts knows the elements the UI kit defines", async () => {
  const define = vi.spyOn(customElements, "define");
  await import("#extensions/app/kit.js");

  expect(define.mock.calls.map(([tag]) => tag).sort()).toEqual(
    Object.keys(KIT_ELEMENTS).sort(),
  );
  for (const [tag, type] of define.mock.calls) {
    const { observedAttributes, properties } = type as unknown as {
      observedAttributes: string[];
      properties: string[];
    };
    expect(Object.keys(KIT_ELEMENTS[tag]!), tag).toEqual(
      expect.arrayContaining([...observedAttributes, ...properties]),
    );
  }
});
