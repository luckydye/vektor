import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsLayout } from "#components/SettingsLayout.tsx";


const tabs = [
  { id: "general", label: "General" },
  { id: "integrations", label: "Integrations" },
  { id: "archive", label: "Archive" },
] as const;

let dispose: (() => void) | undefined;
let host: HTMLElement | undefined;

function mount(initialTab?: string) {
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <SettingsLayout
        tabs={tabs}
        initialTab={initialTab}
        panels={{
          general: () => <p>general panel</p>,
          integrations: () => <p>integrations panel</p>,
          archive: () => <p>archive panel</p>,
        }}
      />
    ),
    host,
  );
  return host;
}

function selectedTabs(root: HTMLElement) {
  return [...root.querySelectorAll("a-tabs-tab[selected]")].map((tab) =>
    tab.textContent?.trim(),
  );
}

function selectedPanels(root: HTMLElement) {
  return [...root.querySelectorAll("a-tabs-panel[selected]")].map((panel) =>
    panel.textContent?.trim(),
  );
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  dispose?.();
  host?.remove();
  dispose = undefined;
  host = undefined;
});

describe("SettingsLayout initial tab", () => {
  it("selects only the tab the deep link asks for", async () => {
    const root = mount("integrations");
    await settle();

    expect(selectedTabs(root)).toEqual(["Integrations"]);
    expect(selectedPanels(root)).toEqual(["integrations panel"]);
  });

  it("falls back to the first tab without an initial tab", async () => {
    const root = mount();
    await settle();

    expect(selectedTabs(root)).toEqual(["General"]);
    expect(selectedPanels(root)).toEqual(["general panel"]);
  });

  it("falls back to the first tab for an unknown id", async () => {
    const root = mount("nope");
    await settle();

    expect(selectedTabs(root)).toEqual(["General"]);
    expect(selectedPanels(root)).toEqual(["general panel"]);
  });
});
