import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastContainer } from "#components/ToastContainer.tsx";
import { useToast } from "#composeables/useToast.ts";
import { renderWithLocale } from "./renderWithLocale.tsx";


function toastNodes(): Element[] {
  return [...document.body.querySelectorAll("#toast-container > div")];
}

async function settle(ms = 0) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

let toast: ReturnType<typeof useToast>;
let dispose: () => void;

beforeEach(async () => {
  toast = useToast();
  for (const t of [...toast.toasts()]) toast.drop(t.id);
  const host = document.createElement("div");
  document.body.append(host);
  const unmount = renderWithLocale(() => <ToastContainer />, host);
  dispose = () => {
    unmount();
    host.remove();
  };
  await settle();
});

afterEach(() => {
  for (const t of [...toast.toasts()]) toast.drop(t.id);
  dispose();
});

describe("toast removal", () => {
  it("shows a toast and teleports it to the body", async () => {
    toast.show("Saved", "success", 0);
    await settle();
    expect(toastNodes()).toHaveLength(1);
    expect(document.body.textContent).toContain("Saved");
  });

  it("removes a dismissed toast even with no animation available", async () => {
    const id = toast.show("Gone soon", "info", 0);
    await settle();
    expect(toastNodes()).toHaveLength(1);

    toast.dismiss(id);
    await settle(50);
    expect(toastNodes()).toHaveLength(0);
  });

  it("removes a toast when its own timer expires", async () => {
    vi.useFakeTimers();
    try {
      toast.show("Auto", "info", 1000);
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      await settle(50);
      expect(toastNodes()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes every toast when several overlap", async () => {
    const ids = [
      toast.show("One", "info", 0),
      toast.show("Two", "info", 0),
      toast.show("Three", "info", 0),
    ];
    await settle();
    expect(toastNodes()).toHaveLength(3);

    for (const id of ids) toast.dismiss(id);
    await settle(50);
    expect(toastNodes()).toHaveLength(0);
  });

  it("survives a double dismiss without stranding the toast", async () => {
    const id = toast.show("Twice", "info", 0);
    await settle();
    toast.dismiss(id);
    toast.dismiss(id);
    await settle(50);
    expect(toastNodes()).toHaveLength(0);
  });

  it("removes the toast when the leave animation is cancelled", async () => {
    const animate = vi.fn(() => {
      const finished = Promise.reject(new Error("cancelled"));
      finished.catch(() => {});
      return { finished, cancel() {} };
    });
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate;

    try {
      const id = toast.show("Cancelled", "info", 0);
      await settle();
      expect(toastNodes()).toHaveLength(1);

      toast.dismiss(id);
      await settle(50);
      expect(animate).toHaveBeenCalled();
      expect(toastNodes()).toHaveLength(0);
    } finally {
      (HTMLElement.prototype as unknown as { animate?: unknown }).animate = undefined;
    }
  });

  it("drops immediately when asked to skip the animation", async () => {
    const id = toast.show("Replaced", "info", 0);
    await settle();
    toast.remove(id);
    await settle();
    expect(toastNodes()).toHaveLength(0);
  });
});

describe("toast cancel button", () => {
  function cancelButton(): HTMLButtonElement | null {
    return document.body.querySelector("#toast-container button[aria-label='Cancel']");
  }

  it("runs the cancel callback when pressed", async () => {
    const cancel = vi.fn();
    toast.show("Uploading report.pdf", "info", 0, { progress: 0.4, cancel });
    await settle();

    const button = cancelButton();
    expect(button).not.toBeNull();
    button?.click();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("hides the button once the raiser clears the callback", async () => {
    const id = toast.show("Uploading report.pdf", "info", 0, {
      progress: 0.9,
      cancel: () => {},
    });
    await settle();
    expect(cancelButton()).not.toBeNull();

    toast.update(id, { message: "Upload complete", type: "success", cancel: undefined });
    await settle();
    expect(cancelButton()).toBeNull();
  });

  it("stays absent on a plain toast", async () => {
    toast.show("Saved", "success", 0);
    await settle();
    expect(cancelButton()).toBeNull();
  });
});
