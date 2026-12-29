import { queryByText } from "@testing-library/dom";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateSpace } from "#components/CreateSpace.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function mount(
  onCreate = vi.fn().mockResolvedValue(() => {}),
  checkSlug = vi.fn().mockResolvedValue(null),
) {
  const onClose = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const unmount = renderWithLocale(
    () =>
      createComponent(CreateSpace, {
        domain: null,
        initialColor: "#f59e0b",
        checkSlug,
        onCreate,
        onClose,
      }),
    container,
  );
  disposers.push(() => {
    unmount();
    container.remove();
  });
  return { onCreate, onClose };
}

function field(name: string): HTMLInputElement {
  const input = document.body.querySelector<HTMLInputElement>(
    `form[id^="create-space-"] input[id$="-${name}"]`,
  );
  if (!input) throw new Error(`no ${name} field`);
  return input;
}

function fill(name: string, value: string) {
  const input = field(name);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit() {
  const form = document.body.querySelector<HTMLFormElement>('form[id^="create-space-"]');
  if (!form) throw new Error("no form");
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("CreateSpace", () => {
  it("creates a space with the compass as its logo", async () => {
    const { onCreate } = mount();
    fill("name", "Trav Space");
    await submit();

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Trav Space",
        slug: "trav-space",
        logoSvg: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
      }),
    );
  });

  it("keeps what was entered and shows the error when creating fails", async () => {
    const message = 'Space with slug "trav-space" already exists';
    mount(vi.fn().mockRejectedValue(new Error(message)));
    fill("name", "Trav Space");
    await submit();

    expect(queryByText(document.body, message)).toBeTruthy();
    expect(field("name").value).toBe("Trav Space");
  });

  it("keeps an edited slug when the name changes", () => {
    mount();
    fill("name", "Trav Space");
    fill("slug", "travel");
    fill("name", "Travel Space");

    expect(field("slug").value).toBe("travel");
  });

  it.each([
    [
      "Not A Slug",
      'Slug must be lowercase letters, numbers and single inner hyphens — try "not-a-slug"',
    ],
    ["docs", '"docs" is reserved by Vektor — pick another slug'],
  ])("rejects the slug %s before creating", async (slug, message) => {
    const { onCreate } = mount();
    fill("name", "Trav Space");
    fill("slug", slug);
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
    expect(queryByText(document.body, message)).toBeTruthy();
  });

  it("says that a slug is taken and does not create", async () => {
    const message = 'Space with slug "trav-space" already exists';
    const { onCreate } = mount(undefined, vi.fn().mockResolvedValue(message));
    fill("slug", "trav-space");
    await vi.waitFor(() => expect(queryByText(document.body, message)).toBeTruthy());
    fill("name", "Trav Space");
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const { onClose } = mount();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    expect(onClose).toHaveBeenCalledOnce();
  });
});
