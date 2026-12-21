import {
  FREEHAND_STYLE,
  type FreehandPoint,
  type FreehandStrokeStyle,
  maxStrokeWidth,
  strokePointBounds,
} from "#canvas-lib/render/freehand.ts";
import type {
  CanvasStroke,
  CanvasStrokeSnapshot,
} from "#canvas-lib/runtime/extensionApi.ts";

function isStoredPoint(value: unknown): value is Omit<FreehandPoint, "width"> & {
  width?: number;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as FreehandPoint).x === "number" &&
    typeof (value as FreehandPoint).y === "number"
  );
}

export function cloneFreehandPoint(point: FreehandPoint): FreehandPoint {
  return { x: point.x, y: point.y, width: point.width };
}

function strokeStyleFromUnknown(value: unknown): FreehandStrokeStyle {
  return typeof value === "object" && value !== null
    ? { ...FREEHAND_STYLE, ...(value as Partial<FreehandStrokeStyle>) }
    : { ...FREEHAND_STYLE };
}

export function strokeToItem(stroke: CanvasStrokeSnapshot): Record<string, unknown> {
  return {
    id: stroke.id,
    points: stroke.points.map(cloneFreehandPoint),
    style: { ...stroke.style },
    ...(stroke.kind === "shape" ? { kind: "shape" } : {}),
    ...(typeof stroke.rotation === "number" ? { rotation: stroke.rotation } : {}),
    ...(stroke.authorId ? { authorId: stroke.authorId } : {}),
    ...(stroke.locked ? { locked: true } : {}),
    updatedAt: stroke.updatedAt,
    z: stroke.updatedAt,
  };
}

export function toCanvasStroke(
  id: string,
  source: CanvasStrokeSnapshot | Record<string, unknown>,
): CanvasStroke {
  const read = (key: keyof CanvasStrokeSnapshot) =>
    (source as Record<string, unknown>)[key];
  const pointsValue = read("points");
  const style = strokeStyleFromUnknown(read("style"));
  const points = Array.isArray(pointsValue)
    ? pointsValue.filter(isStoredPoint).map((point) => ({
        x: point.x,
        y: point.y,
        width: point.width ?? style.width,
      }))
    : [];
  const authorId = read("authorId");
  return {
    id,
    points,
    style,
    kind: read("kind") === "shape" ? "shape" : undefined,
    rotation:
      typeof read("rotation") === "number" && Number.isFinite(read("rotation"))
        ? Number(read("rotation"))
        : undefined,
    authorId: typeof authorId === "string" ? authorId : undefined,
    locked: read("locked") === true || undefined,
    updatedAt:
      typeof read("updatedAt") === "number" && Number.isFinite(read("updatedAt"))
        ? Number(read("updatedAt"))
        : Date.now(),
  };
}

function distanceToSegment(
  point: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

export function hitTestCanvasStroke(
  strokes: readonly CanvasStroke[],
  world: { x: number; y: number },
  worldToScreenScale: number,
): string | null {
  const scale = worldToScreenScale || 1;
  for (let i = strokes.length - 1; i >= 0; i -= 1) {
    const stroke = strokes[i];
    const points = stroke.points;
    const slop = 8 / scale;
    const reach = maxStrokeWidth(stroke.style) / 2 + slop;
    const bounds = strokePointBounds(stroke);
    if (
      !bounds ||
      world.x < bounds.minX - reach ||
      world.x > bounds.maxX + reach ||
      world.y < bounds.minY - reach ||
      world.y > bounds.maxY + reach
    ) {
      continue;
    }
    if (points.length === 1) {
      if (
        Math.hypot(world.x - points[0].x, world.y - points[0].y) <=
        points[0].width / 2 + slop
      ) {
        return stroke.id;
      }
      continue;
    }
    for (let j = 1; j < points.length; j += 1) {
      const threshold = Math.max(points[j - 1].width, points[j].width) / 2 + slop;
      if (distanceToSegment(world, points[j - 1], points[j]) <= threshold) {
        return stroke.id;
      }
    }
  }
  return null;
}
