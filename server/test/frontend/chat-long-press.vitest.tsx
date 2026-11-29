import { afterEach, describe, expect, it, vi } from "vitest";
import type { AIChatMessage } from "#api/client.ts";
import { AIChatMessages } from "#components/AIChatMessages.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";

/**
 * On touch, holding a finger on a message opens its actions — the ones a mouse
 * finds in the hover toolbar — and a finger that moves first is scrolling.
 */

const messages: AIChatMessage[] = [
  { role: "user", content: "Find me a workshop", timestamp: 1, seq: 1, authorId: "user_1" },
  { role: "assistant", content: "Here are three.", timestamp: 2, seq: 2 },
];

let dispose: (() => void) | undefined;
let host: HTMLElement | undefined;

afterEach(async () => {
  dispose?.();
  host?.remove();
  dispose = undefined;
  host = undefined;
  // The popover removes its body-level portal 150ms after it is hidden.
  await new Promise((resolve) => setTimeout(resolve, 200));
});

function mount() {
  const onRevert = vi.fn();
  const onOpenThread = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  dispose = renderWithLocale(
    () => (
      <AIChatMessages
        messages={messages}
        isGenerating={false}
        sessionStartedAt={null}
        emptyTitle="Empty"
        emptyHint=""
        canRevert={(message) => message.authorId === "user_1"}
        onRevert={onRevert}
        onOpenThread={onOpenThread}
      />
    ),
    host,
  );
  return { onRevert, onOpenThread };
}

/** The row drawing `text`, which the touch handlers sit on. */
function rowOf(text: string): HTMLElement {
  const content = [...document.querySelectorAll<HTMLElement>(".markdown-content")].find(
    (element) => element.textContent?.includes(text),
  );
  const row = content?.closest<HTMLElement>(".group\\/message");
  if (!row) throw new Error(`No row for "${text}"`);
  return row;
}

/** A touch event at a point; happy-dom has no `Touch` to build one from. */
function touch(type: string, target: HTMLElement, x: number, y: number): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const points = type === "touchend" ? [] : [{ clientX: x, clientY: y, target }];
  Object.defineProperty(event, "touches", { value: points });
  target.dispatchEvent(event);
  return event;
}

/** The actions the open menu offers, by label. */
function menuItems(): Map<string, HTMLButtonElement> {
  const items = document.querySelectorAll<HTMLButtonElement>("a-list-item button");
  return new Map([...items].map((button) => [button.textContent?.trim() ?? "", button]));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the menu is shown: its sheet, portalled to the body, is enabled. */
const menuOpen = () => document.querySelector(".popover-sheet[enabled]") !== null;

describe("long-press message menu", () => {
  it("opens a message's actions after a held finger", async () => {
    const { onRevert } = mount();
    const row = rowOf("Find me a workshop");

    touch("touchstart", row, 40, 40);
    await wait(600);
    const lifted = touch("touchend", row, 40, 40);

    // The lifted finger must not click through and close the menu again.
    expect(lifted.defaultPrevented).toBe(true);
    expect(menuOpen()).toBe(true);
    expect([...menuItems().keys()]).toEqual([
      "Copy text",
      "Edit from here",
      "Reply in thread",
    ]);

    menuItems().get("Edit from here")?.click();
    expect(onRevert).toHaveBeenCalledWith(1);
    // The portal reflects its state on its next update.
    await wait(50);
    expect(menuOpen()).toBe(false);
  });

  it("offers only what applies to the message", async () => {
    mount();
    const row = rowOf("Here are three.");

    touch("touchstart", row, 40, 40);
    await wait(600);
    touch("touchend", row, 40, 40);

    // Not the viewer's own message, so it cannot be rewound to.
    expect([...menuItems().keys()]).toEqual(["Copy text", "Reply in thread"]);
  });

  it("treats a finger that moves as a scroll", async () => {
    mount();
    const row = rowOf("Find me a workshop");

    touch("touchstart", row, 40, 40);
    touch("touchmove", row, 40, 80);
    await wait(600);
    const lifted = touch("touchend", row, 40, 80);

    expect(lifted.defaultPrevented).toBe(false);
    expect(menuOpen()).toBe(false);
    expect(menuItems().size).toBe(0);
  });

  it("treats a quick tap as a tap", async () => {
    mount();
    const row = rowOf("Find me a workshop");

    touch("touchstart", row, 40, 40);
    await wait(100);
    const lifted = touch("touchend", row, 40, 40);
    await wait(600);

    expect(lifted.defaultPrevented).toBe(false);
    expect(menuItems().size).toBe(0);
  });
});
