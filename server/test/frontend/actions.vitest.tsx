import { createEffect, createRoot, createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { Actions } from "#utils/actions.ts";
import { registerScopedAction } from "#utils/scopedAction.ts";


const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const [id] of [...Actions.entries()]) Actions.unregister(id);
});

function inRoot<T>(setup: () => T): T {
  let value!: T;
  createRoot((dispose) => {
    disposers.push(dispose);
    value = setup();
  });
  return value;
}

const noop = { run: async () => {} };

describe("registerScopedAction", () => {
  it("removes the action when its owner is disposed", () => {
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      registerScopedAction("document:unpublish", { ...noop, group: "document:danger" });
    });

    expect(Actions.get("document:unpublish")).toBeTruthy();

    dispose();

    expect(Actions.get("document:unpublish")).toBeUndefined();
    expect(Actions.group("document:danger")).toEqual([]);
  });

  it("removes the action when a re-running effect no longer registers it", async () => {
    const [hasDocument, setHasDocument] = createSignal(true);

    inRoot(() => {
      createEffect(() => {
        if (!hasDocument()) return;
        registerScopedAction("document:duplicate", { ...noop, group: "document" });
      });
    });
    await Promise.resolve();

    expect(Actions.get("document:duplicate")).toBeTruthy();

    setHasDocument(false);
    await Promise.resolve();

    expect(Actions.get("document:duplicate")).toBeUndefined();
  });

  it("keeps the live registration when a second owner replaced it first", () => {
    let disposeFirst!: () => void;
    createRoot((d) => {
      disposeFirst = d;
      registerScopedAction("document:share", { ...noop, title: "first" });
    });

    inRoot(() => registerScopedAction("document:share", { ...noop, title: "second" }));

    disposeFirst();

    expect(Actions.get("document:share")?.title).toBe("second");
  });

  it("drops the keyboard shortcut along with the action", () => {
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      registerScopedAction("document:archive", noop);
    });
    Actions.mapShortcut("shift-a", "document:archive");

    const event = new KeyboardEvent("keydown", { key: "a", shiftKey: true });
    expect(Actions.getActionForShortcut(event)).toBe("document:archive");

    dispose();

    expect(Actions.getActionForShortcut(event)).toBeUndefined();
    Actions.unmapShortcut("shift-a", "document:archive");
  });
});

describe("document-scoped actions in components", () => {
  it("register through the owner-scoped helper", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join, relative, resolve } = await import("node:path");

    const root = resolve(process.cwd(), "src/components");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(path)) files.push(path);
      }
    };
    walk(root);

    const offenders = files.flatMap((file) => {
      const lines = readFileSync(file, "utf8").split("\n");
      return lines.flatMap((line, index) => {
        if (!/Actions\.register\(/.test(line)) return [];
        const options = lines.slice(index, index + 12).join("\n");
        if (!/group:\s*"document(?::danger|:dev)?"/.test(options)) return [];
        return [`${relative(root, file)}:${index + 1}`];
      });
    });

    expect(offenders).toEqual([]);
  });
});

describe("Actions.unregister", () => {
  it("matches the lowercasing register() applies", () => {
    Actions.register("Document:MixedCase", noop);
    Actions.unregister("Document:MixedCase");
    expect(Actions.get("document:mixedcase")).toBeUndefined();
  });
});
