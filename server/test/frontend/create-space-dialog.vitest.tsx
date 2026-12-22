import { queryByText } from "@testing-library/dom";
import { createComponent, type JSX } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateSpaceDialog } from "#components/CreateSpaceDialog.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";


const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

type Props = Record<string, unknown>;

function mount(props: Props) {
  const container = document.createElement("div");
  document.body.append(container);
  const unmount = renderWithLocale(
    () => createComponent(CreateSpaceDialog as (props: Props) => JSX.Element, props),
    container,
  );
  disposers.push(() => {
    unmount();
    container.remove();
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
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
  await settle();
}

describe("CreateSpaceDialog", () => {
  it("keeps the dialog open and shows the error when creating fails", async () => {
    const onUpdateShow = vi.fn();
    const onCreate = vi
      .fn()
      .mockRejectedValue(new Error('Space with slug "trav-space" already exists'));
    mount({ show: true, onUpdateShow, onCreate });
    await settle();

    fill("name", "Trav Space");
    await submit();

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Trav Space", slug: "trav-space" }),
    );
    expect(onUpdateShow).not.toHaveBeenCalled();
    expect(
      queryByText(document.body, 'Space with slug "trav-space" already exists'),
    ).toBeTruthy();
    expect(field("name").value).toBe(
      "Trav Space",
    );
  });

  it("closes once the create resolves", async () => {
    const onUpdateShow = vi.fn();
    const onCreate = vi.fn().mockResolvedValue(undefined);
    mount({ show: true, onUpdateShow, onCreate });
    await settle();

    fill("name", "Fresh Space");
    await submit();

    expect(onCreate).toHaveBeenCalled();
    expect(onUpdateShow).toHaveBeenCalledWith(false);
  });

  it("rejects a bad slug before calling onCreate", async () => {
    const onCreate = vi.fn();
    mount({ show: true, onCreate });
    await settle();

    fill("name", "Trav Space");
    fill("slug", "Not A Slug");
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
    expect(
      queryByText(
        document.body,
        'Slug must be lowercase letters, numbers and single inner hyphens — try "not-a-slug"',
      ),
    ).toBeTruthy();
  });

  it("rejects a slug the app's own routes own", async () => {
    const onCreate = vi.fn();
    mount({ show: true, onCreate });
    await settle();

    fill("name", "Docs Space");
    fill("slug", "docs");
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
    expect(
      queryByText(document.body, '"docs" is reserved by Vektor — pick another slug'),
    ).toBeTruthy();
  });
});
