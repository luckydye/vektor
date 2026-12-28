import type * as Y from "yjs";
import { bodyFromMarkdown, writeBodyMarkdown } from "#canvas-lib/document/bodyText.ts";
import {
  type CanvasSync,
  type CanvasTransport,
  createCanvasSync,
} from "#canvas-lib/document/canvasSync.ts";
import {
  dataRefs,
  EXTENSION_STATE_ID,
  EXTENSION_STATE_TYPE,
  type FlattenedItem,
  flattenShape,
  flattenStroke,
  objectToItem,
  objectType,
  STROKE_TYPE,
} from "#canvas-lib/document/format/object.ts";
import { readProperty, sameValue } from "#canvas-lib/document/format/properties.ts";
import {
  type BBox,
  encodeCursorRecord,
  encodeObjectRecord,
  encodePoints,
  type PropertyValue,
  preamble,
} from "#canvas-lib/document/format/records.ts";
import { createCanvasObjectStore } from "#canvas-lib/document/objectStore.ts";
import { shapeToItem } from "#canvas-lib/document/serialization.ts";
import { strokeToItem } from "#canvas-lib/document/strokes.ts";
import type { FreehandPoint } from "#canvas-lib/render/freehand.ts";
import type { CanvasSerializedShape, CanvasStrokeSnapshot } from "./extensionApi.ts";
import type { CanvasExtensionManager } from "./registry.ts";

interface CanvasDocumentOptions {
  transport: CanvasTransport;
  extensions: CanvasExtensionManager;
  bounds(id: string): BBox | null;
  pinned(): ReadonlySet<string>;
  onBounds(bounds: BBox): void;
  onReload(): void;
  onError(error: Error): void;
}

export type CanvasDocument = ReturnType<typeof createCanvasDocument>;

const ITEM_KEY =
  /^(type|z|updatedAt|authorId|locked|rotation|kind|points|(frame|style|data|refs)\..+)$/;

export function createCanvasDocument(options: CanvasDocumentOptions) {
  const store = createCanvasObjectStore({
    bounds: options.bounds,
    send: (records) => sync.send(records),
  });
  const sync: CanvasSync = createCanvasSync({
    transport: options.transport,
    store,
    pinned: options.pinned,
    bounds: options.bounds,
    onBounds: options.onBounds,
    onReload: options.onReload,
    onError: options.onError,
  });

  function shapeItem(id: string): Record<string, unknown> | null {
    const object = store.view(id);
    if (!object || !store.live(id)) return null;
    const type = objectType(object);
    if (type === STROKE_TYPE || type === EXTENSION_STATE_TYPE) return null;
    return objectToItem(object, store.textOf(id)).item;
  }

  function strokeEntries(): {
    id: string;
    points: unknown;
    updatedAt: unknown;
    item(): Record<string, unknown>;
  }[] {
    const result = [];
    for (const id of store.objects.keys()) {
      const object = store.view(id);
      if (!object || !store.live(id) || objectType(object) !== STROKE_TYPE) continue;
      result.push({
        id,
        points: readProperty(object.properties, "points"),
        updatedAt: readProperty(object.properties, "updatedAt"),
        item: () => objectToItem(object, undefined).item,
      });
    }
    return result;
  }

  function put(flat: FlattenedItem): void {
    const existing = store.view(flat.id);
    if (!existing || !store.live(flat.id)) {
      store.create(
        flat.id,
        flat.entries,
        flat.text !== undefined ? bodyFromMarkdown(flat.text) : undefined,
      );
      return;
    }
    const named = new Set(flat.entries.map(([key]) => key));
    const entries: [string, PropertyValue][] = flat.entries.filter(
      ([key, value]) => !sameValue(readProperty(existing.properties, key), value),
    );
    for (const [key, entry] of existing.properties) {
      if (entry.value !== null && ITEM_KEY.test(key) && !named.has(key))
        entries.push([key, null]);
    }
    if (entries.length > 0) store.write(flat.id, entries);
    if (flat.text !== undefined && flat.text !== (store.textOf(flat.id) ?? ""))
      setText(flat.id, flat.text);
  }

  function setText(id: string, text: string): void {
    const editing = store.editingBodies().has(id);
    writeBodyMarkdown(store.editBody(id), text);
    if (!editing) store.releaseBody(id);
  }

  function putShape(shape: CanvasSerializedShape): void {
    put(flattenShape(shapeToItem(shape, options.extensions)));
  }

  function putStroke(stroke: CanvasStrokeSnapshot): void {
    put(flattenStroke(strokeToItem(stroke)));
  }

  function patchShape(
    id: string,
    group: "frame" | "style" | "data",
    patch: Record<string, unknown>,
  ): void {
    const object = store.view(id);
    if (!object) return;
    const entries: [string, PropertyValue][] = Object.entries(patch).map(
      ([key, value]) => [
        `${group}.${key}`,
        value === undefined ? null : (JSON.parse(JSON.stringify(value)) as PropertyValue),
      ],
    );
    if (group === "data") {
      const type = objectType(object) ?? "";
      const data = objectToItem(object, undefined).item.data as Record<string, unknown>;
      const refs = dataRefs(type, { ...data, ...patch });
      for (const [role, ref] of Object.entries(refs)) entries.push([`refs.${role}`, ref]);
      for (const key of object.properties.keys()) {
        if (key.startsWith("refs.") && !(key.slice(5) in refs)) entries.push([key, null]);
      }
    }
    entries.push(["updatedAt", Date.now()]);
    store.write(id, entries);
  }

  function setLocked(id: string, locked: boolean): void {
    store.write(id, [
      ["locked", locked ? true : null],
      ["updatedAt", Date.now()],
    ]);
  }

  function setZ(id: string, z: number): void {
    store.write(id, [
      ["z", z],
      ["updatedAt", Date.now()],
    ]);
  }

  function setStrokePoints(id: string, points: FreehandPoint[], rotation?: number): void {
    store.write(id, [
      ["points", encodePoints(points)],
      ...(rotation !== undefined
        ? ([["rotation", rotation]] as [string, PropertyValue][])
        : []),
      ["updatedAt", Date.now()],
    ]);
  }

  function setStrokeStyle(id: string, style: Record<string, unknown>): void {
    store.write(id, [
      ...Object.entries(style).map(
        ([key, value]) =>
          [`style.${key}`, value as PropertyValue] as [string, PropertyValue],
      ),
      ["updatedAt", Date.now()],
    ]);
  }

  function extensionState(): Y.Doc {
    if (!store.live(EXTENSION_STATE_ID)) {
      store.transact(
        () => store.create(EXTENSION_STATE_ID, [["type", EXTENSION_STATE_TYPE]]),
        "internal",
      );
    }
    return store.editBody(EXTENSION_STATE_ID);
  }

  return {
    store,
    sync,
    extensionState,
    shapeItem,
    strokeEntries,
    has: (id: string) => store.live(id),
    putShape,
    putStroke,
    patchShape,
    setText,
    setLocked,
    setZ,
    setStrokePoints,
    setStrokeStyle,
    remove: (id: string) => store.remove(id),
    transact: (fn: () => void) => store.transact(fn),
    /** Writes what follows from the change that is being reported, to be undone together. */
    derive: (fn: () => void) => store.transact(fn, "derived"),
    destroy: () => sync.destroy(),
  };
}

/** Counts as in view everywhere, so that nothing of a snapshot is ever evicted. */
const EVERYWHERE: BBox = [
  -Number.MAX_SAFE_INTEGER,
  -Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER,
];

function snapshotRecords(snapshot: CanvasSnapshotItems): Uint8Array[] {
  const records: Uint8Array[] = [];
  const store = createCanvasObjectStore({
    bounds: () => EVERYWHERE,
    send: (sent) => records.push(...sent.map(encodeObjectRecord)),
  });
  store.transact(() => {
    for (const { id, entries, text } of [
      ...snapshot.shapes.map(flattenShape),
      ...snapshot.strokes.map(flattenStroke),
    ]) {
      store.create(id, entries, text !== undefined ? bodyFromMarkdown(text) : undefined);
    }
  });
  return records;
}

export interface CanvasSnapshotItems {
  shapes: Record<string, unknown>[];
  strokes: Record<string, unknown>[];
}

/** A canvas without a server: it starts out as `snapshot`, and its edits go nowhere. */
export function localCanvasTransport(
  snapshot: CanvasSnapshotItems = { shapes: [], strokes: [] },
): CanvasTransport {
  let isDelivered = false;
  return {
    join(handlers) {
      queueMicrotask(() =>
        handlers.joined({ epoch: "local", seq: 0, bounds: [0, 0, 0, 0] }),
      );
      return { send() {}, leave() {} };
    },
    outbox: () => null,
    async load({ views }) {
      const bytes = [preamble()];
      // The first region brings the whole snapshot, so later ones have nothing to add.
      if (views && !isDelivered) {
        isDelivered = true;
        bytes.push(...snapshotRecords(snapshot));
      }
      bytes.push(encodeCursorRecord("local"));
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of bytes) controller.enqueue(chunk);
          controller.close();
        },
      });
    },
  };
}
