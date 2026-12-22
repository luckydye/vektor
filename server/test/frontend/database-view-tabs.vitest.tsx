import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DatabaseDocumentView,
  type DatabaseExtensionView,
} from "#components/DatabaseDocumentView.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";


vi.mock("#components/DatabaseView.tsx", () => ({
  DatabaseView: () => <p>table panel</p>,
}));

vi.mock("#components/ExtensionView.tsx", () => ({
  ExtensionView: () => <p>extension panel</p>,
}));

vi.mock("#composeables/useToast.ts", () => ({
  useToast: () => ({ error: () => {}, success: () => {} }),
}));

vi.mock("#api/client.ts", () => ({
  api: { document: { patch: async () => ({}) } },
}));

const DOCUMENT_ID = "doc_1";
const STORAGE_KEY = `database-view:${DOCUMENT_ID}`;
const BOARD_VIEW_ID = "ext_1:/board";

const boardView: DatabaseExtensionView = {
  extensionId: "ext_1",
  extensionName: "Board",
  route: { path: "/board", title: "Board" } as DatabaseExtensionView["route"],
};

let dispose: (() => void) | undefined;
let host: HTMLElement | undefined;

function mount(views: () => DatabaseExtensionView[]) {
  host = document.createElement("div");
  const toolbarSlot = document.createElement("div");
  toolbarSlot.id = "document-toolbar-slot";
  const app = document.createElement("div");
  host.append(toolbarSlot, app);
  document.body.append(host);
  dispose = renderWithLocale(
    () => (
      <DatabaseDocumentView
        databaseDocumentId={DOCUMENT_ID}
        spaceId="space_1"
        views={views()}
        extensionsLoading={false}
        viewConfig={JSON.stringify({ viewIds: [BOARD_VIEW_ID] })}
      />
    ),
    app,
  );
  return host;
}

function selectedView(root: HTMLElement) {
  return root.querySelector<HTMLElement>('[slot="trigger"]')?.title;
}

function pickView(title: string) {
  const items = [...document.body.querySelectorAll("a-list-item button")];
  const item = items.find((button) => button.textContent?.trim() === title);
  if (!item) throw new Error(`no "${title}" in the view menu`);
  (item as HTMLButtonElement).click();
}

function panel(root: HTMLElement) {
  return root.querySelector('[role="tabpanel"]')?.textContent?.trim();
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => localStorage.clear());

afterEach(() => {
  dispose?.();
  host?.remove();
  dispose = undefined;
  host = undefined;
});

describe("database view persistence", () => {
  it("starts on Table when nothing is stored", async () => {
    const root = mount(() => [boardView]);
    await settle();

    expect(selectedView(root)).toBe("Table");
    expect(panel(root)).toBe("table panel");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("stores the view the user picks", async () => {
    const root = mount(() => [boardView]);
    await settle();

    pickView("Board");
    await settle();

    expect(selectedView(root)).toBe("Board");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(BOARD_VIEW_ID));
  });

  it("restores a stored extension view on the next mount", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(BOARD_VIEW_ID));

    const root = mount(() => [boardView]);
    await settle();

    expect(selectedView(root)).toBe("Board");
    expect(panel(root)).toBe("extension panel");
  });

  it("restores once the views query resolves after mount", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(BOARD_VIEW_ID));
    const [views, setViews] = createSignal<DatabaseExtensionView[]>([]);

    const root = mount(views);
    await settle();
    expect(selectedView(root)).toBe("Table");

    setViews([boardView]);
    await settle();

    expect(selectedView(root)).toBe("Board");
    expect(panel(root)).toBe("extension panel");
  });

  it("stays on Table when the stored view is gone for good", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify("ext_removed:/gone"));

    const root = mount(() => [boardView]);
    await settle();

    expect(selectedView(root)).toBe("Table");
    expect(panel(root)).toBe("table panel");
  });
});
