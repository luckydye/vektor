import * as Y from "yjs";
import { objectBounds } from "#canvas-lib/agent/objectBounds.ts";
import { bodyMarkdown, writeBodyMarkdown } from "#canvas-lib/document/bodyText.ts";
import {
  applyRecord,
  bodyDoc,
  type CanvasObject,
  createObject,
  EXTENSION_STATE_TYPE,
  type FlattenedItem,
  flattenShape,
  flattenStroke,
  objectDeleted,
  objectRefs,
  objectToItem,
  objectType,
} from "#canvas-lib/document/format/object.ts";
import {
  type Clock,
  createClock,
  readProperty,
  sameValue,
} from "#canvas-lib/document/format/properties.ts";
import {
  type BBox,
  encodeObjectRecord,
  type PropertyGroup,
  type PropertyValue,
} from "#canvas-lib/document/format/records.ts";
import {
  type CanvasWorkingSet,
  readAllCanvasObjects,
  readCanvasObjects,
} from "./store.ts";

export interface CanvasSnapshot {
  version: 1;
  shapes: Record<string, unknown>[];
  strokes: Record<string, unknown>[];
}

export async function readCanvasSnapshot(ws: CanvasWorkingSet): Promise<CanvasSnapshot> {
  const objects = await readAllCanvasObjects(ws);
  const shapes: Record<string, unknown>[] = [];
  const strokes: Record<string, unknown>[] = [];
  for (const object of objects) {
    if (objectType(object) === EXTENSION_STATE_TYPE) continue;
    const { kind, item } = objectToItem(object, bodyMarkdown(object.body));
    if (kind === "shape") shapes.push(item);
    else strokes.push(item);
  }
  return { version: 1, shapes, strokes };
}

export function parseCanvasSnapshot(content: string): {
  shapes?: unknown;
  strokes?: unknown;
} {
  if (!content.trim()) return {};
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Canvas content must be an object with shapes and strokes");
  }
  return parsed as { shapes?: unknown; strokes?: unknown };
}

let clock: Clock | undefined;

/** Made on first use: Workers allow no random values while a module loads. */
function serverClock(): Clock {
  clock ??= createClock();
  return clock;
}

function flatten(item: Record<string, unknown>, kind: "shape" | "stroke"): FlattenedItem {
  return kind === "shape" ? flattenShape(item) : flattenStroke(item);
}

export async function diffCanvasSnapshot(
  ws: CanvasWorkingSet,
  next: { shapes?: unknown; strokes?: unknown },
): Promise<{ ids: string[]; records: Uint8Array[] }> {
  const current = new Map(
    (await readAllCanvasObjects(ws))
      .filter((object) => objectType(object) !== EXTENSION_STATE_TYPE)
      .map((object) => [object.id, object]),
  );
  const items = (value: unknown, kind: "shape" | "stroke") =>
    (Array.isArray(value) ? value : [])
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string",
      )
      .map((item) => flatten(item, kind));
  const wanted = [...items(next.shapes, "shape"), ...items(next.strokes, "stroke")];
  const revived = await readCanvasObjects(
    ws,
    wanted.filter((flat) => !current.has(flat.id)).map((flat) => flat.id),
  );

  const writes = new Map<
    string,
    { group: PropertyGroup | null; body: Uint8Array; full: boolean }
  >();
  const merged = new Map(current);
  for (const flat of wanted) {
    const existing = current.get(flat.id);
    const state = existing ?? revived.get(flat.id) ?? createObject(flat.id);
    const entries: [string, PropertyValue][] = existing
      ? flat.entries.filter(
          ([key, value]) => !sameValue(readProperty(existing.properties, key), value),
        )
      : [...flat.entries, ["deleted", false]];
    if (existing) {
      const kept = new Set(flat.entries.map(([key]) => key));
      for (const [key, entry] of existing.properties) {
        if (entry.value !== null && !kept.has(key) && key !== "deleted") {
          entries.push([key, null]);
        }
      }
    }
    let body: Uint8Array = new Uint8Array(0);
    const text = flat.text ?? "";
    if ((state.body ? bodyMarkdown(state.body) : "") !== text) {
      const doc = bodyDoc(state.body);
      const before = Y.encodeStateVector(doc);
      writeBodyMarkdown(doc, text);
      body = Y.encodeStateAsUpdate(doc, before);
    }
    if (entries.length === 0 && body.length === 0) continue;
    const group =
      entries.length > 0 ? { ...serverClock().next(state.properties), entries } : null;
    const after = createObject(flat.id);
    after.properties = new Map(state.properties);
    after.body = state.body;
    applyRecord(after, { groups: group ? [group] : [], body });
    merged.set(flat.id, after);
    writes.set(flat.id, { group, body, full: !existing });
  }
  const wantedIds = new Set(wanted.map((flat) => flat.id));
  for (const [id, object] of current) {
    if (wantedIds.has(id)) continue;
    const group = {
      ...serverClock().next(object.properties),
      entries: [["deleted", true]] as [string, PropertyValue][],
    };
    const after = createObject(id);
    after.properties = new Map(object.properties);
    applyRecord(after, { groups: [group], body: new Uint8Array(0) });
    merged.set(id, after);
    writes.set(id, { group, body: new Uint8Array(0), full: false });
  }
  if (writes.size === 0) return { ids: [], records: [] };

  const lookup = (id: string) => {
    const object = merged.get(id);
    return object && !objectDeleted(object) ? object : undefined;
  };
  for (const [id, object] of merged) {
    if (writes.has(id) || objectDeleted(object)) continue;
    if (objectRefs(object).some((ref) => writes.has(ref))) {
      writes.set(id, { group: null, body: new Uint8Array(0), full: false });
    }
  }
  const records = [...writes].map(([id, write]) => {
    const object = merged.get(id) as CanvasObject;
    const bbox: BBox = objectBounds(object, lookup) ?? [0, 0, 0, 0];
    return encodeObjectRecord({
      id,
      seq: 0,
      bbox,
      refs: objectRefs(object),
      deleted: objectDeleted(object),
      full: write.full,
      groups: write.group ? [write.group] : [],
      body: write.full ? (object.body ?? new Uint8Array(0)) : write.body,
    });
  });
  return { ids: [...writes.keys()], records };
}
