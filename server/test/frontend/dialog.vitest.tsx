import { getByRole, queryByRole, queryByText } from "@testing-library/dom";
import { createComponent, createSignal, type JSX } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "#components/ContextMenu.tsx";
import { Dialog } from "#components/Dialog.tsx";
import { DialogFooter } from "#components/DialogFooter.tsx";
import { SelectItem } from "#components/SelectItem.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

type Props = Record<string, unknown>;

function mount(Component: unknown, props: Props = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const unmount = renderWithLocale(
    () => createComponent(Component as (props: Props) => JSX.Element, props),
    container,
  );
  const cleanup = () => {
    unmount();
    container.remove();
  };
  disposers.push(cleanup);
  return { container, cleanup };
}


async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function layer(): HTMLElement | null {
  return document.body.querySelector(".dialog-layer");
}

function isOpen(): boolean {
  const el = layer();
  return el !== null && !el.hasAttribute("hidden");
}

describe("Dialog", () => {
  it("stays mounted but hidden while closed", async () => {
    mount(Dialog, { show: false, title: "Settings" });
    await settle();
    expect(layer()).toBeTruthy();
    expect(isOpen()).toBe(false);
  });

  it("teleports its panel to the body and shows the title when open", async () => {
    mount(Dialog, { show: true, title: "Delete space" });
    await settle();
    expect(isOpen()).toBe(true);
    expect(document.body.querySelector(".dialog-panel")).toBeTruthy();
    expect(queryByText(document.body, "Delete space")).toBeTruthy();
  });

  it("only enables the blur trap while open", async () => {
    const [show, setShow] = createSignal(false);
    mount(Dialog, {
      get show() {
        return show();
      },
      title: "Trap",
    });
    await settle();
    expect(layer()?.hasAttribute("enabled")).toBe(false);

    setShow(true);
    await settle();
    expect(layer()?.hasAttribute("enabled")).toBe(true);
  });

  it("opens and closes as the show prop changes", async () => {
    const [show, setShow] = createSignal(false);
    mount(Dialog, {
      get show() {
        return show();
      },
      title: "Later",
    });
    await settle();
    expect(isOpen()).toBe(false);

    setShow(true);
    await settle();
    expect(isOpen()).toBe(true);

    setShow(false);
    await settle();
    expect(isOpen()).toBe(false);
  });

  it("reports a close from the header button", async () => {
    const onClose = vi.fn();
    mount(Dialog, { show: true, title: "Closable", onClose });
    await settle();
    getByRole(document.body, "button", { name: "Close" }).click();
    expect(onClose).toHaveBeenCalled();
  });

  it("dismisses on a backdrop click, and not when that is disabled", async () => {
    const dismissible = vi.fn();
    const first = mount(Dialog, { show: true, title: "A", onClose: dismissible });
    await settle();
    getByRole(document.body, "button", { name: "Close dialog" }).click();
    expect(dismissible).toHaveBeenCalled();
    first.cleanup();

    const sticky = vi.fn();
    mount(Dialog, {
      show: true,
      title: "B",
      closeOnBackdrop: false,
      onClose: sticky,
    });
    await settle();
    getByRole(document.body, "button", { name: "Close dialog" }).click();
    expect(sticky).not.toHaveBeenCalled();
  });

  it("cleans the body up when unmounted", async () => {
    const { cleanup } = mount(Dialog, { show: true, title: "Transient" });
    await settle();
    expect(layer()).toBeTruthy();
    cleanup();
    await settle();
    expect(layer()).toBeNull();
  });
});

describe("DialogFooter", () => {
  it("renders a cancel and a confirm action", () => {
    const { container } = mount(DialogFooter, { confirmLabel: "Create" });
    expect(getByRole(container, "button", { name: "Cancel" })).toBeTruthy();
    expect(getByRole(container, "button", { name: "Create" })).toBeTruthy();
  });

  it("reports cancel and confirm separately", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const { container } = mount(DialogFooter, {
      confirmLabel: "Create",
      onCancel,
      onConfirm,
    });
    getByRole(container, "button", { name: "Create" }).click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    getByRole(container, "button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("swaps in the pending label and disables both actions", () => {
    const { container } = mount(DialogFooter, {
      confirmLabel: "Delete",
      pendingLabel: "Deleting…",
      pending: true,
    });
    expect(
      getByRole(container, "button", { name: "Deleting…" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      getByRole(container, "button", { name: "Cancel" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("disables only confirm for an incomplete form", () => {
    const { container } = mount(DialogFooter, {
      confirmLabel: "Save",
      disabled: true,
    });
    expect(
      getByRole(container, "button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      getByRole(container, "button", { name: "Cancel" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("submits a named form instead of emitting confirm", () => {
    const onConfirm = vi.fn();
    const { container } = mount(DialogFooter, {
      confirmLabel: "Create",
      form: "create-thing",
      onConfirm,
    });
    const confirm = getByRole(container, "button", { name: "Create" });
    expect(confirm.getAttribute("type")).toBe("submit");
    expect(confirm.getAttribute("form")).toBe("create-thing");
    confirm.click();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("applies the danger tone to confirm only", () => {
    const { container } = mount(DialogFooter, {
      confirmLabel: "Delete",
      tone: "danger",
    });
    expect(getByRole(container, "button", { name: "Delete" }).className).toContain(
      "button-danger",
    );
    expect(getByRole(container, "button", { name: "Cancel" }).className).not.toContain(
      "button-danger",
    );
  });

  it("right-aligns instead of splitting when asked", () => {
    const split = mount(DialogFooter, { confirmLabel: "A" });
    const end = mount(DialogFooter, { confirmLabel: "A", layout: "end" });
    expect(getByRole(split.container, "button", { name: "A" }).className).toContain(
      "flex-1",
    );
    expect(getByRole(end.container, "button", { name: "A" }).className).not.toContain(
      "flex-1",
    );
  });
});

describe("SelectItem", () => {
  it("renders its label as a button", () => {
    const { container } = mount(SelectItem, { label: "Text" });
    expect(getByRole(container, "button", { name: "Text" })).toBeTruthy();
  });

  it("reports a click natively, with no relay", () => {
    const onClick = vi.fn();
    const { container } = mount(SelectItem, { label: "Text", onClick });
    getByRole(container, "button").click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("marks selection visually", () => {
    const on = mount(SelectItem, { label: "T", selected: true });
    const off = mount(SelectItem, { label: "T", selected: false });
    expect(queryByRole(on.container, "button")?.className).not.toBe(
      queryByRole(off.container, "button")?.className,
    );
  });
});

describe("ContextMenu", () => {
  it("exposes a labelled trigger button", () => {
    const { container } = mount(ContextMenu, {});
    const trigger = getByRole(container, "button", { name: "Document actions" });
    expect(trigger.getAttribute("slot")).toBe("trigger");
  });

  it("renders its slotted items inside the popover", () => {
    const { container } = mount(ContextMenu, {});
    expect(container.querySelector("a-popover")).toBeTruthy();
    expect(container.querySelector("a-list")).toBeTruthy();
  });
});
