import * as Y from "yjs";
import { bodyMarkdown, fragmentMarkdown } from "./bodyText.ts";
import {
  applyRecord,
  BODY_FIELD,
  bodyDoc,
  type CanvasObject,
  createObject,
  objectDeleted,
  objectRefs,
  STROKE_TYPE,
} from "./format/object.ts";
import {
  type Clock,
  compareTimestamps,
  createClock,
  readProperty,
  sameValue,
  stateToGroups,
  type Timestamp,
} from "./format/properties.ts";
import type {
  BBox,
  ObjectRecord,
  PropertyGroup,
  PropertyValue,
} from "./format/records.ts";

/**
 * `derived` changes follow from the one that is being reported to the listeners. An abandoned
 * gesture is reported as `internal`, since the store itself did not change.
 */
type ChangeOrigin = "local" | "undo" | "remote" | "internal" | "derived";

interface CanvasStoreOptions {
  bounds(id: string): BBox | null;
  send(records: ObjectRecord[]): void;
}

interface UndoKey {
  previous: PropertyValue | undefined;
  stamp: Timestamp;
  /** The write that set `previous`, if the property was set before. */
  previousStamp?: Timestamp;
}

type UndoEntry = Map<string, Map<string, UndoKey>>;

/** A change of an element's text; the undo manager of its body knows what changed. */
interface BodyStep {
  body: string;
}

type UndoStep = UndoEntry | BodyStep;

interface PendingObject {
  entries: Map<string, PropertyValue>;
  body: Uint8Array[];
  full: boolean;
}

type WrittenRecords = Map<
  string,
  { group: PropertyGroup | null; body: Uint8Array; full: boolean }
>;

export type CanvasObjectStore = ReturnType<typeof createCanvasObjectStore>;

export function createCanvasObjectStore(options: CanvasStoreOptions) {
  const objects = new Map<string, CanvasObject>();
  const texts = new Map<string, string>();
  const liveBodies = new Map<string, Y.Doc>();
  const listeners = new Set<(ids: ReadonlySet<string>, origin: ChangeOrigin) => void>();
  const clock: Clock = createClock();
  const bodyHistories = new Map<string, Y.UndoManager>();
  const undoStack: UndoStep[] = [];
  const redoStack: UndoStep[] = [];

  let overlay: Map<string, Map<string, PropertyValue>> | null = null;
  let gestureUndo: UndoEntry | null = null;
  let pending: Map<string, PendingObject> | null = null;
  let pendingOrigin: ChangeOrigin = "local";
  /** The change being reported: the undo step it belongs to, and what to send after it. */
  let reported: { step: UndoEntry | null; derived: WrittenRecords[] } | null = null;
  let depth = 0;

  function notify(ids: ReadonlySet<string>, origin: ChangeOrigin) {
    if (ids.size === 0) return;
    for (const listener of [...listeners]) listener(ids, origin);
  }

  function view(id: string): CanvasObject | undefined {
    const object = objects.get(id);
    const shown = overlay?.get(id);
    if (!object || !shown) return object;
    const properties = new Map(object.properties);
    for (const [key, value] of shown) {
      properties.set(key, {
        value,
        counter: Number.MAX_SAFE_INTEGER,
        writer: "f".repeat(16),
      });
    }
    return { id, properties, body: object.body };
  }

  function live(id: string): boolean {
    const object = view(id);
    return Boolean(object && !objectDeleted(object));
  }

  function textOf(id: string): string | undefined {
    const doc = liveBodies.get(id);
    if (doc) return fragmentMarkdown(doc.getXmlFragment(BODY_FIELD));
    const object = objects.get(id);
    if (!object?.body) return undefined;
    let text = texts.get(id);
    if (text === undefined) {
      text = bodyMarkdown(object.body);
      texts.set(id, text);
    }
    return text;
  }

  function transact(fn: () => void, origin: ChangeOrigin = "local"): void {
    if (depth === 0) {
      pending = new Map();
      pendingOrigin = origin;
    }
    depth++;
    try {
      fn();
    } finally {
      depth--;
      if (depth === 0) {
        const written = pending as Map<string, PendingObject>;
        pending = null;
        if (!foldIntoOverlay(written, pendingOrigin)) commit(written, pendingOrigin);
      }
    }
  }

  function foldIntoOverlay(
    written: Map<string, PendingObject>,
    origin: ChangeOrigin,
  ): boolean {
    if (!overlay || (origin !== "local" && origin !== "derived")) return false;
    for (const change of written.values()) {
      if (change.full || change.body.length > 0) return false;
    }
    for (const [id, change] of written) {
      let shown = overlay.get(id);
      if (!shown) {
        shown = new Map();
        overlay.set(id, shown);
      }
      for (const [key, value] of change.entries) shown.set(key, value);
    }
    notify(new Set(written.keys()), origin);
    return true;
  }

  function pendingFor(id: string): PendingObject {
    if (!pending) throw new Error("Canvas writes must run inside a transaction");
    let entry = pending.get(id);
    if (!entry) {
      entry = { entries: new Map(), body: [], full: false };
      pending.set(id, entry);
    }
    return entry;
  }

  function write(id: string, entries: Iterable<[string, PropertyValue]>): void {
    if (overlay && depth === 0) {
      let shown = overlay.get(id);
      if (!shown) {
        shown = new Map();
        overlay.set(id, shown);
      }
      for (const [key, value] of entries) shown.set(key, value);
      notify(new Set([id]), "local");
      return;
    }
    if (depth === 0) {
      transact(() => write(id, entries));
      return;
    }
    const target = pendingFor(id);
    for (const [key, value] of entries) target.entries.set(key, value);
  }

  function create(
    id: string,
    entries: Iterable<[string, PropertyValue]>,
    body?: Uint8Array,
  ) {
    const run = () => {
      const target = pendingFor(id);
      target.full = true;
      target.entries.set("deleted", false);
      for (const [key, value] of entries) target.entries.set(key, value);
      if (body && body.length > 0) target.body.push(body);
    };
    if (depth === 0) transact(run);
    else run();
  }

  function remove(id: string): void {
    write(id, [["deleted", true]]);
  }

  function writeBody(id: string, update: Uint8Array): void {
    const run = () => pendingFor(id).body.push(update);
    if (depth === 0) transact(run);
    else run();
  }

  function commit(written: Map<string, PendingObject>, origin: ChangeOrigin): void {
    const undo: UndoEntry = new Map();
    const records: WrittenRecords = new Map();
    for (const [id, change] of written) {
      const object = objects.get(id) ?? createObject(id);
      objects.set(id, object);
      let group: PropertyGroup | null = null;
      const entries = [...change.entries].filter(
        ([key, value]) =>
          change.full || !sameValue(readProperty(object.properties, key), value),
      );
      if (entries.length > 0) {
        const stamp = clock.next(object.properties);
        group = { ...stamp, entries };
        const keys = new Map<string, UndoKey>(
          change.full
            ? [
                [
                  "deleted",
                  {
                    previous: true,
                    stamp,
                    previousStamp: object.properties.get("deleted"),
                  },
                ],
              ]
            : entries.map(([key]) => [
                key,
                {
                  previous: readProperty(object.properties, key),
                  stamp,
                  previousStamp: object.properties.get(key),
                },
              ]),
        );
        undo.set(id, keys);
      }
      const body =
        change.body.length > 0 ? Y.mergeUpdates(change.body) : new Uint8Array(0);
      if (!group && body.length === 0) continue;
      applyRecord(object, { groups: group ? [group] : [], body });
      texts.delete(id);
      const revived = group?.entries.some(
        ([key, value]) => key === "deleted" && value === false,
      );
      records.set(id, { group, body, full: change.full || Boolean(revived) });
    }
    if (records.size === 0) return;
    if (undo.size > 0) {
      if (origin === "local" && gestureUndo) {
        mergeUndo(gestureUndo, undo);
        // On the stack before listeners run, so they read the right canUndo.
        if (undoStack.includes(gestureUndo)) clearRedo();
        else pushStep(gestureUndo);
      } else if (origin === "local") {
        pushStep(undo);
      } else if (origin === "undo") {
        pendingUndoTarget?.push(undo);
      }
    }
    const changed = new Set(records.keys());
    if (origin === "derived") {
      if (!reported) throw new Error("A derived change needs one that it follows from");
      if (reported.step) mergeUndo(reported.step, undo);
      for (const [id, keys] of undo) {
        for (const [key, { previousStamp }] of keys) {
          if (previousStamp) restamp(id, key, previousStamp);
        }
      }
      // Others must know an element before they hear what became of it.
      reported.derived.push(records);
      notify(changed, "derived");
      return;
    }
    const step = origin === "local" ? (gestureUndo ?? undo) : undo;
    const report = { step: undo.size > 0 ? step : null, derived: [] };
    reported = report;
    try {
      notify(changed, origin === "remote" ? "remote" : "local");
    } finally {
      reported = null;
    }
    for (const written of [records, ...report.derived]) options.send(buildRecords(written));
  }

  function buildRecords(written: WrittenRecords): ObjectRecord[] {
    const result: ObjectRecord[] = [];
    for (const [id, write] of written) {
      const object = objects.get(id) as CanvasObject;
      result.push({
        ...summaryRecord(id),
        full: write.full,
        groups: write.full
          ? stateToGroups(object.properties)
          : write.group
            ? [write.group]
            : [],
        body: write.full ? (object.body ?? new Uint8Array(0)) : write.body,
      });
    }
    for (const id of referencing(new Set(written.keys()))) {
      if (written.has(id)) continue;
      result.push(summaryRecord(id));
    }
    return result;
  }

  function summaryRecord(id: string): ObjectRecord {
    const object = objects.get(id) as CanvasObject;
    return {
      id,
      seq: 0,
      bbox: options.bounds(id) ?? [0, 0, 0, 0],
      refs: objectRefs(object),
      deleted: objectDeleted(object),
      full: false,
      groups: [],
      body: new Uint8Array(0),
    };
  }

  function referencing(ids: ReadonlySet<string>): Set<string> {
    const found = new Set<string>();
    let frontier = new Set(ids);
    while (frontier.size > 0) {
      const next = new Set<string>();
      for (const object of objects.values()) {
        if (found.has(object.id) || ids.has(object.id) || objectDeleted(object)) continue;
        if (objectRefs(object).some((ref) => frontier.has(ref))) {
          found.add(object.id);
          next.add(object.id);
        }
      }
      frontier = next;
    }
    return found;
  }

  function applyRemote(
    records: readonly ObjectRecord[],
    source: "user" | "ai" = "user",
  ): void {
    const previous = new Map<string, Map<string, Omit<UndoKey, "stamp">>>();
    if (source === "ai") {
      for (const record of records) {
        const object = objects.get(record.id);
        const keys = new Set<string>();
        for (const group of record.groups) {
          for (const [key] of group.entries) keys.add(key);
        }
        if (record.full) {
          for (const key of object?.properties.keys() ?? []) keys.add(key);
          keys.add("deleted");
        }
        const values = new Map<string, Omit<UndoKey, "stamp">>();
        for (const key of keys) {
          values.set(key, {
            previous: object ? readProperty(object.properties, key) : undefined,
            previousStamp: object?.properties.get(key),
          });
        }
        if (record.full && !object) values.set("deleted", { previous: true });
        previous.set(record.id, values);
      }
    }

    const changed = new Set<string>();
    for (const record of records) {
      let object = objects.get(record.id);
      if (!object) {
        object = createObject(record.id);
        objects.set(record.id, object);
      }
      const result = applyRecord(object, record);
      if (result.body) {
        texts.delete(record.id);
        const doc = liveBodies.get(record.id);
        if (doc) Y.applyUpdate(doc, record.body, store);
      }
      if (result.keys.length > 0 || result.body || record.groups.length === 0) {
        changed.add(record.id);
      }
    }

    if (source === "ai") {
      const entry: UndoEntry = new Map();
      for (const record of records) {
        const object = objects.get(record.id);
        const values = previous.get(record.id);
        if (!object || !values) continue;
        const keys = new Map<string, UndoKey>();
        for (const [key, before] of values) {
          const current = object.properties.get(key);
          if (!current) continue;
          keys.set(key, {
            ...before,
            stamp: { counter: current.counter, writer: current.writer },
          });
        }
        if (keys.size > 0) entry.set(record.id, keys);
      }
      if (entry.size > 0) pushStep(entry);
    }

    notify(changed, "remote");
  }

  function clearRedo(): void {
    redoStack.length = 0;
    for (const history of bodyHistories.values()) history.clear(false, true);
  }

  function pushStep(step: UndoStep): void {
    clearRedo();
    // Typing that goes on after another step must not be merged into the one before it.
    for (const [id, history] of bodyHistories)
      if (!("body" in step) || step.body !== id) history.stopCapturing();
    undoStack.push(step);
  }

  function mergeUndo(into: UndoEntry, next: UndoEntry): void {
    for (const [id, keys] of next) {
      const merged = into.get(id);
      if (!merged) {
        into.set(id, keys);
        continue;
      }
      for (const [key, undoKey] of keys) {
        const earlier = merged.get(key);
        merged.set(
          key,
          earlier ? { ...earlier, stamp: undoKey.stamp } : undoKey,
        );
      }
    }
  }

  function beginGesture(): void {
    overlay ??= new Map();
    gestureUndo ??= new Map();
  }

  function endGesture(commitIt: boolean): void {
    const shown = overlay;
    overlay = null;
    try {
      if (!shown || shown.size === 0) return;
      if (!commitIt) {
        notify(new Set(shown.keys()), "internal");
        return;
      }
      transact(() => {
        for (const [id, entries] of shown) write(id, entries);
      });
    } finally {
      gestureUndo = null;
    }
  }

  let pendingUndoTarget: UndoStep[] | null = null;

  function revert(entry: UndoEntry, into: UndoStep[]): void {
    pendingUndoTarget = into;
    const reverted: [id: string, key: string, undoKey: UndoKey][] = [];
    try {
      transact(() => {
        for (const [id, keys] of entry) {
          const object = objects.get(id);
          if (!object) continue;
          const entries: [string, PropertyValue][] = [];
          for (const [key, undoKey] of keys) {
            const current = object.properties.get(key);
            if (!current || compareTimestamps(current, undoKey.stamp) !== 0) continue;
            entries.push([key, undoKey.previous ?? (key === "deleted" ? false : null)]);
            reverted.push([id, key, undoKey]);
          }
          if (entries.length > 0) write(id, entries);
        }
      }, "undo");
    } finally {
      pendingUndoTarget = null;
    }
    for (const [id, key, { previousStamp }] of reverted) {
      if (previousStamp) restamp(id, key, previousStamp);
    }
  }

  /** Makes the steps that set a value recognise it again after a revert has rewritten it. */
  function restamp(id: string, key: string, from: Timestamp): void {
    const current = objects.get(id)?.properties.get(key);
    if (!current) throw new Error(`Reverted property ${key} of ${id} is gone`);
    const stamp = { counter: current.counter, writer: current.writer };
    for (const entry of [...undoStack, ...redoStack]) {
      if ("body" in entry) continue;
      const undoKey = entry.get(id)?.get(key);
      if (undoKey && compareTimestamps(undoKey.stamp, from) === 0) undoKey.stamp = stamp;
    }
  }

  function bodyHistory(id: string): Y.UndoManager {
    const history = bodyHistories.get(id);
    if (!history) throw new Error(`The text of ${id} has no history`);
    return history;
  }

  /** Yjs passes over steps that others have made void, so those have to go here too. */
  function dropVoidSteps(stack: UndoStep[], id: string, left: number): void {
    const own = stack.filter((step) => "body" in step && step.body === id);
    for (const step of own.slice(left)) stack.splice(stack.indexOf(step), 1);
  }

  function undo(): void {
    const step = undoStack.pop();
    if (!step) return;
    if (!("body" in step)) {
      revert(step, redoStack);
      return;
    }
    const history = bodyHistory(step.body);
    history.undo();
    dropVoidSteps(undoStack, step.body, history.undoStack.length);
  }

  function redo(): void {
    const step = redoStack.pop();
    if (!step) return;
    if (!("body" in step)) {
      revert(step, undoStack);
      return;
    }
    const history = bodyHistory(step.body);
    history.redo();
    dropVoidSteps(redoStack, step.body, history.redoStack.length);
  }

  /** The element whose text the next step changes, null if it changes something else. */
  function nextBody(direction: "undo" | "redo"): string | null {
    const step = (direction === "undo" ? undoStack : redoStack).at(-1);
    return step && "body" in step ? step.body : null;
  }

  function undoIds(): Set<string> {
    const ids = new Set<string>();
    for (const step of [...undoStack, ...redoStack]) {
      if ("body" in step) ids.add(step.body);
      else for (const id of step.keys()) ids.add(id);
    }
    return ids;
  }

  function editBody(id: string): Y.Doc {
    let doc = liveBodies.get(id);
    if (doc) return doc;
    doc = bodyDoc(objects.get(id)?.body ?? null);
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === store) return;
      writeBody(id, update);
    });
    liveBodies.set(id, doc);
    return doc;
  }

  /** The body for an editor: what is typed into it can be undone like any other change. */
  function editText(id: string): Y.Doc {
    const doc = editBody(id);
    if (bodyHistories.has(id)) return doc;
    const history = new Y.UndoManager(doc.getXmlFragment(BODY_FIELD));
    doc.on("beforeTransaction", ({ origin }: Y.Transaction) => {
      if (origin !== store) history.addTrackedOrigin(origin);
    });
    history.on("stack-item-added", ({ type, origin }) => {
      if (origin !== history) pushStep({ body: id });
      else (type === "redo" ? redoStack : undoStack).push({ body: id });
    });
    history.on("stack-item-updated", clearRedo);
    bodyHistories.set(id, history);
    return doc;
  }

  function releaseBody(id: string): void {
    const doc = liveBodies.get(id);
    if (!doc) return;
    liveBodies.delete(id);
    doc.destroy();
    texts.delete(id);
  }

  function evict(ids: Iterable<string>): void {
    const removed = new Set<string>();
    for (const id of ids) {
      if (liveBodies.has(id)) continue;
      objects.delete(id);
      texts.delete(id);
      removed.add(id);
    }
    notify(removed, "remote");
  }

  function clear(): void {
    const ids = new Set(objects.keys());
    objects.clear();
    texts.clear();
    for (const doc of liveBodies.values()) doc.destroy();
    liveBodies.clear();
    bodyHistories.clear();
    undoStack.length = 0;
    redoStack.length = 0;
    overlay = null;
    notify(ids, "remote");
  }

  const store = {
    objects,
    view,
    live,
    textOf,
    transact,
    write,
    create,
    remove,
    writeBody,
    applyRemote,
    beginGesture,
    endGesture,
    undo,
    redo,
    isGesturing: () => overlay !== null,
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    undoIds,
    nextBody,
    editBody,
    editText,
    releaseBody,
    editingBodies: () => new Set(liveBodies.keys()),
    evict,
    clear,
    summaryRecord,
    isStroke: (id: string) =>
      readProperty(objects.get(id)?.properties ?? new Map(), "type") === STROKE_TYPE,
    listen(listener: (ids: ReadonlySet<string>, origin: ChangeOrigin) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return store;
}
