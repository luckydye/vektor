import type {
  CanvasSerializedShape,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { normalizeRotation, toNumber } from "#canvas-lib/runtime/geometry.ts";
import type { CanvasExtensionManager } from "#canvas-lib/runtime/registry.ts";

function readNested(value: unknown, key: string): unknown {
  if (value && typeof value === "object") {
    return (value as Record<string, unknown>)[key];
  }
  return undefined;
}

export function shapeFromSource(
  id: string,
  source: CanvasSerializedShape | Record<string, unknown>,
  context: {
    extensions: CanvasExtensionManager;
    currentOrigin: string;
    defaultSpaceId: string;
  },
): CanvasShape | null {
  const read = (key: string): unknown => (source as Record<string, unknown>)[key];

  const typeValue = read("type");
  if (!context.extensions.has(typeValue)) return null;
  const type = typeValue;
  const extension = context.extensions.get(type);
  const defaultSize = extension.defaults.size;
  const minSize = extension.defaults.minSize;
  const frameValue = read("frame");
  const updatedAt = toNumber(read("updatedAt"), Date.now());
  const styleValue = read("style");
  const dataValue = read("data");

  const storedData =
    dataValue && typeof dataValue === "object"
      ? { ...(dataValue as Record<string, unknown>) }
      : {};
  const rawData = { ...extension.defaults.data, ...storedData };

  return {
    id,
    type,
    frame: {
      x: toNumber(readNested(frameValue, "x"), 0),
      y: toNumber(readNested(frameValue, "y"), 0),
      width: Math.max(
        minSize.width,
        toNumber(readNested(frameValue, "width"), defaultSize.width),
      ),
      height: Math.max(
        minSize.height,
        toNumber(readNested(frameValue, "height"), defaultSize.height),
      ),
      rotation: normalizeRotation(toNumber(readNested(frameValue, "rotation"), 0)),
    },
    style: {
      color:
        typeof readNested(styleValue, "color") === "string"
          ? String(readNested(styleValue, "color"))
          : extension.defaults.style.color,
    },
    data:
      extension.storage?.parseData?.(rawData, {
        currentOrigin: context.currentOrigin,
        defaultSpaceId: context.defaultSpaceId,
      }) ?? rawData,
    authorId: typeof read("authorId") === "string" ? String(read("authorId")) : undefined,
    locked: read("locked") === true || undefined,
    updatedAt,
    z: toNumber(read("z"), updatedAt),
  };
}

export function shapeToItem(
  shape: CanvasSerializedShape,
  extensions: CanvasExtensionManager,
): Record<string, unknown> {
  const data =
    extensions.get(shape.type).storage?.serializeData?.(shape.data) ?? shape.data;
  return {
    id: shape.id,
    type: shape.type,
    frame: {
      x: shape.frame.x,
      y: shape.frame.y,
      ...(extensions.persistsSize(shape.type)
        ? { width: shape.frame.width, height: shape.frame.height }
        : {}),
      rotation: shape.frame.rotation,
    },
    style: { color: shape.style.color },
    data: Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined),
    ),
    ...(shape.authorId ? { authorId: shape.authorId } : {}),
    ...(shape.locked ? { locked: true } : {}),
    updatedAt: shape.updatedAt,
    z: shape.z ?? shape.updatedAt,
  };
}
