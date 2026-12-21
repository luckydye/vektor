import { maxStrokeWidth, strokePointBounds } from "#canvas-lib/render/freehand.ts";
import type { CanvasStroke } from "./extensionApi.ts";

export type Rect = { x: number; y: number; width: number; height: number };

export const MIN_FONT_SCALE = 0.3;
const MAX_FONT_SCALE = 10;

export function clampFontScale(value: number): number {
  return Math.min(MAX_FONT_SCALE, Math.max(MIN_FONT_SCALE, value));
}

export function toNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

export function rectIntersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

export function strokeBounds(points: readonly CanvasPoint[]): Rect | null {
  if (points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function unionBounds(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const minX = Math.min(...rects.map((rect) => rect.x));
  const minY = Math.min(...rects.map((rect) => rect.y));
  const maxX = Math.max(...rects.map((rect) => rect.x + rect.width));
  const maxY = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function isSequence(boxes: readonly Rect[], axis: "x" | "y"): boolean {
  const size = axis === "x" ? "width" : "height";
  const sorted = [...boxes].sort((a, b) => a[axis] - b[axis]);
  return sorted.every((box, index) => {
    if (index === 0) return true;
    const previous = sorted[index - 1];
    const tolerance = Math.min(previous[size], box[size]) * 0.25;
    return box[axis] >= previous[axis] + previous[size] - tolerance;
  });
}

export function tidyLayout(boxes: readonly Rect[], gap: number): CanvasPoint[] {
  const origin = unionBounds(boxes);
  if (!origin) return [];
  const widest = Math.max(...boxes.map((box) => box.width));
  const averageWidth = boxes.reduce((sum, box) => sum + box.width, 0) / boxes.length;
  const column = isSequence(boxes, "y");
  const row = !column && isSequence(boxes, "x");
  const rowWidth = column
    ? widest
    : row
      ? Number.POSITIVE_INFINITY
      : Math.max(Math.ceil(Math.sqrt(boxes.length * 2)) * (averageWidth + gap), widest);
  const order = boxes
    .map((box, index) => ({ box, index }))
    .sort((a, b) => (row ? a.box.x - b.box.x : a.box.y - b.box.y || a.box.x - b.box.x));

  const positions: CanvasPoint[] = [];
  let x = origin.x;
  let y = origin.y;
  let rowHeight = 0;
  for (const { box, index } of order) {
    if (x > origin.x && x + box.width > origin.x + rowWidth) {
      x = origin.x;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    positions[index] = { x, y };
    x += box.width + gap;
    rowHeight = Math.max(rowHeight, box.height);
  }
  return positions;
}

export function isPointInRect(point: CanvasPoint, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export type CanvasPoint = { x: number; y: number };

export type CanvasRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
};

const DEGREES_TO_RADIANS = Math.PI / 180;

export function normalizeRotation(rotation: number | undefined): number {
  const value = Number.isFinite(rotation) ? Number(rotation) : 0;
  return ((value % 360) + 360) % 360;
}

function radians(rotation: number | undefined) {
  return normalizeRotation(rotation) * DEGREES_TO_RADIANS;
}

export function rotateVector(
  point: CanvasPoint,
  rotation: number | undefined,
): CanvasPoint {
  const angle = radians(rotation);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
}

function shapeCenter(shape: CanvasRect): CanvasPoint {
  return { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 };
}

export function rotatedShapeCorners(shape: CanvasRect): CanvasPoint[] {
  const center = shapeCenter(shape);
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  return [
    { x: -halfWidth, y: -halfHeight },
    { x: halfWidth, y: -halfHeight },
    { x: halfWidth, y: halfHeight },
    { x: -halfWidth, y: halfHeight },
  ].map((corner) => {
    const rotated = rotateVector(corner, shape.rotation);
    return { x: center.x + rotated.x, y: center.y + rotated.y };
  });
}

export function rotatedShapeBounds(shape: CanvasRect): CanvasRect {
  const corners = rotatedShapeCorners(shape);
  const minX = Math.min(...corners.map((corner) => corner.x));
  const minY = Math.min(...corners.map((corner) => corner.y));
  const maxX = Math.max(...corners.map((corner) => corner.x));
  const maxY = Math.max(...corners.map((corner) => corner.y));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function pointInRotatedShape(point: CanvasPoint, shape: CanvasRect): boolean {
  const center = shapeCenter(shape);
  const local = rotateVector(
    { x: point.x - center.x, y: point.y - center.y },
    -normalizeRotation(shape.rotation),
  );
  return Math.abs(local.x) <= shape.width / 2 && Math.abs(local.y) <= shape.height / 2;
}

export function rotationFromPointer(center: CanvasPoint, point: CanvasPoint): number {
  return normalizeRotation(
    (Math.atan2(point.y - center.y, point.x - center.x) * 180) / Math.PI + 90,
  );
}

export function snapRotation(rotation: number, increment = 15): number {
  return normalizeRotation(Math.round(rotation / increment) * increment);
}

export function pointOnRotatedShape(
  shape: CanvasRect,
  localPoint: CanvasPoint,
): CanvasPoint {
  const center = shapeCenter(shape);
  const localFromCenter = {
    x: localPoint.x - shape.width / 2,
    y: localPoint.y - shape.height / 2,
  };
  const rotated = rotateVector(localFromCenter, shape.rotation);
  return { x: center.x + rotated.x, y: center.y + rotated.y };
}

export function localPointInShape(shape: CanvasRect, point: CanvasPoint): CanvasPoint {
  const center = shapeCenter(shape);
  const local = rotateVector(
    { x: point.x - center.x, y: point.y - center.y },
    -normalizeRotation(shape.rotation),
  );
  return { x: local.x + shape.width / 2, y: local.y + shape.height / 2 };
}

export type ResizeHandle = { x: -1 | 0 | 1; y: -1 | 0 | 1 };

export const CORNER_HANDLES: readonly ResizeHandle[] = [
  { x: -1, y: -1 },
  { x: 1, y: -1 },
  { x: 1, y: 1 },
  { x: -1, y: 1 },
];

export function resizeRotatedShape(params: {
  initial: CanvasRect;
  handle: ResizeHandle;
  pointer: CanvasPoint;
  minSize: { width: number; height: number };
  aspect?: number;
}): Pick<CanvasRect, "x" | "y" | "width" | "height"> {
  const { initial, handle } = params;
  const topLeft = rotatedShapeCorners(initial)[0];
  const local = rotateVector(
    { x: params.pointer.x - topLeft.x, y: params.pointer.y - topLeft.y },
    -(initial.rotation ?? 0),
  );
  const span = (side: -1 | 0 | 1, at: number, size: number) =>
    side === 1 ? at : side === -1 ? size - at : size;

  let width = span(handle.x, local.x, initial.width);
  let height = span(handle.y, local.y, initial.height);
  if (params.aspect && handle.x !== 0 && handle.y !== 0) {
    width = Math.max(width, height * params.aspect, params.minSize.width);
    height = width / params.aspect;
    if (height < params.minSize.height) {
      height = params.minSize.height;
      width = height * params.aspect;
    }
  } else {
    width = Math.max(params.minSize.width, width);
    height = Math.max(params.minSize.height, height);
  }

  const left = handle.x === -1 ? initial.width - width : 0;
  const top = handle.y === -1 ? initial.height - height : 0;
  const centerOffset = rotateVector(
    { x: left + width / 2, y: top + height / 2 },
    initial.rotation,
  );
  return {
    x: topLeft.x + centerOffset.x - width / 2,
    y: topLeft.y + centerOffset.y - height / 2,
    width,
    height,
  };
}

export interface ScreenSize {
  width: number;
  height: number;
}

export interface ViewportCamera {
  centerX: number;
  centerY: number;
  zoom: number;
}

export interface FitReference {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorldTransform {
  scale: number;
  dx: number;
  dy: number;
}

export function computeFitScale(screen: ScreenSize, fit: FitReference): number {
  if (screen.width <= 0 || screen.height <= 0 || fit.width <= 0 || fit.height <= 0)
    return 1;
  return Math.min(screen.width / fit.width, screen.height / fit.height);
}

export function buildTransform(
  camera: ViewportCamera,
  screen: ScreenSize,
  fit: FitReference,
): WorldTransform {
  const fitScale = computeFitScale(screen, fit);
  const scale = fitScale * camera.zoom;
  return {
    scale,
    dx: screen.width * 0.5 - camera.centerX * scale,
    dy: screen.height * 0.5 - camera.centerY * scale,
  };
}

export function worldToScreen(wx: number, wy: number, t: WorldTransform) {
  return { x: wx * t.scale + t.dx, y: wy * t.scale + t.dy };
}

export function screenToWorld(sx: number, sy: number, t: WorldTransform) {
  return { x: (sx - t.dx) / t.scale, y: (sy - t.dy) / t.scale };
}

type SnapGuideAxis = "x" | "y";
type SnapGuideKind = "edge" | "center" | "custom";
type SnapGuideSource = "target" | "custom";

export interface WorldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapGuide {
  axis: SnapGuideAxis;
  value: number;
  kind: SnapGuideKind;
  source: SnapGuideSource;
  sourceId: string;
  label?: string;
  priority?: number;
}

export interface SnapTarget {
  id: string;
  bounds: WorldRect;
  include?: Array<"edges" | "center">;
}

interface SnapGuideQuery {
  camera: ViewportCamera;
  screen: ScreenSize;
  fit: FitReference;
  targets?: SnapTarget[];
  radiusPx?: number;
}

interface SnapRectOptions {
  guides: readonly SnapGuide[];
  bounds: WorldRect;
  threshold: number;
}

interface SnapRectResult {
  dx: number;
  dy: number;
  guides: SnapGuide[];
}

interface SnapCandidate {
  delta: number;
  guide: SnapGuide;
  distance: number;
}

const SNAP_GUIDE_DISTANCE_EPSILON = 1e-6;

function pushRectGuides(
  guides: SnapGuide[],
  rect: WorldRect,
  source: SnapGuideSource,
  sourceId: string,
  include: Array<"edges" | "center"> = ["edges", "center"],
) {
  if (include.includes("edges")) {
    guides.push(
      { axis: "x", value: rect.x, kind: "edge", source, sourceId, label: "left" },
      {
        axis: "x",
        value: rect.x + rect.width,
        kind: "edge",
        source,
        sourceId,
        label: "right",
      },
      { axis: "y", value: rect.y, kind: "edge", source, sourceId, label: "top" },
      {
        axis: "y",
        value: rect.y + rect.height,
        kind: "edge",
        source,
        sourceId,
        label: "bottom",
      },
    );
  }

  if (include.includes("center")) {
    guides.push(
      {
        axis: "x",
        value: rect.x + rect.width / 2,
        kind: "center",
        source,
        sourceId,
        label: "center-x",
        priority: 1,
      },
      {
        axis: "y",
        value: rect.y + rect.height / 2,
        kind: "center",
        source,
        sourceId,
        label: "center-y",
        priority: 1,
      },
    );
  }
}

export function worldViewportBounds(
  camera: ViewportCamera,
  screen: ScreenSize,
  fit: FitReference,
  radiusPx = 0,
): WorldRect {
  const transform = buildTransform(camera, screen, fit);
  const topLeft = screenToWorld(0, 0, transform);
  const bottomRight = screenToWorld(screen.width, screen.height, transform);
  const padding = radiusPx / transform.scale;

  return {
    x: topLeft.x - padding,
    y: topLeft.y - padding,
    width: bottomRight.x - topLeft.x + padding * 2,
    height: bottomRight.y - topLeft.y + padding * 2,
  };
}

function computeSnapGuides(query: SnapGuideQuery): SnapGuide[] {
  const radiusPx = query.radiusPx ?? 96;
  const bounds = worldViewportBounds(query.camera, query.screen, query.fit, radiusPx);
  const minX = bounds.x;
  const maxX = bounds.x + bounds.width;
  const minY = bounds.y;
  const maxY = bounds.y + bounds.height;
  const candidates: SnapGuide[] = [];

  for (const target of query.targets ?? []) {
    pushRectGuides(candidates, target.bounds, "target", target.id, target.include);
  }

  return candidates.filter((guide) =>
    guide.axis === "x"
      ? guide.value >= minX && guide.value <= maxX
      : guide.value >= minY && guide.value <= maxY,
  );
}

function snapCandidateKey(candidate: SnapCandidate): string {
  return `${candidate.guide.source}:${candidate.guide.sourceId}:${
    candidate.guide.kind
  }:${candidate.guide.label ?? ""}`;
}

function isBetterSnapCandidate(
  candidate: SnapCandidate,
  current: SnapCandidate | null,
): boolean {
  if (!current) return true;
  if (candidate.distance < current.distance - SNAP_GUIDE_DISTANCE_EPSILON) {
    return true;
  }
  if (candidate.distance > current.distance + SNAP_GUIDE_DISTANCE_EPSILON) {
    return false;
  }

  const candidatePriority = candidate.guide.priority ?? 0;
  const currentPriority = current.guide.priority ?? 0;
  if (candidatePriority !== currentPriority) {
    return candidatePriority > currentPriority;
  }

  if (
    Math.abs(candidate.guide.value - current.guide.value) > SNAP_GUIDE_DISTANCE_EPSILON
  ) {
    return candidate.guide.value < current.guide.value;
  }

  return snapCandidateKey(candidate) < snapCandidateKey(current);
}

function snapRectToGuides(options: SnapRectOptions): SnapRectResult {
  const { bounds, guides, threshold } = options;
  const movingX = [bounds.x, bounds.x + bounds.width * 0.5, bounds.x + bounds.width];
  const movingY = [bounds.y, bounds.y + bounds.height * 0.5, bounds.y + bounds.height];
  let bestX: SnapCandidate | null = null;
  let bestY: SnapCandidate | null = null;

  for (const guide of guides) {
    const values = guide.axis === "x" ? movingX : movingY;
    for (const value of values) {
      const delta = guide.value - value;
      const distance = Math.abs(delta);
      if (distance > threshold) continue;
      const candidate = { delta, guide, distance };
      if (guide.axis === "x" && isBetterSnapCandidate(candidate, bestX)) {
        bestX = candidate;
      } else if (guide.axis === "y" && isBetterSnapCandidate(candidate, bestY)) {
        bestY = candidate;
      }
    }
  }

  return {
    dx: bestX?.delta ?? 0,
    dy: bestY?.delta ?? 0,
    guides: [bestX?.guide, bestY?.guide].filter((guide): guide is SnapGuide =>
      Boolean(guide),
    ),
  };
}

interface SnapView {
  scale: number;
  camera: ViewportCamera;
  screen: ScreenSize;
  fit: FitReference;
  candidates: readonly SnapTarget[];
}

interface DragSnapOptions extends SnapView {
  bounds: WorldRect | null;
  dx: number;
  dy: number;
  disabled: boolean;
}

interface ResizeSnapOptions extends SnapView {
  resize: Parameters<typeof resizeRotatedShape>[0];
}

const SNAP_PROXIMITY_PX = 320;
const SNAP_THRESHOLD_PX = 6;

function nearbySnapGuides(view: SnapView, bounds: WorldRect): SnapGuide[] {
  const margin = SNAP_PROXIMITY_PX / view.scale;
  const near: WorldRect = {
    x: bounds.x - margin,
    y: bounds.y - margin,
    width: bounds.width + margin * 2,
    height: bounds.height + margin * 2,
  };
  return computeSnapGuides({
    camera: view.camera,
    screen: view.screen,
    fit: view.fit,
    targets: view.candidates.filter((target) => rectsOverlap(near, target.bounds)),
  });
}

export function snapDragOffset(options: DragSnapOptions): SnapRectResult {
  const { bounds, dx, dy, scale } = options;
  if (options.disabled || !bounds) return { dx, dy, guides: [] };

  const moved = { ...bounds, x: bounds.x + dx, y: bounds.y + dy };
  const snap = snapRectToGuides({
    guides: nearbySnapGuides(options, moved),
    bounds: moved,
    threshold: SNAP_THRESHOLD_PX / scale,
  });

  return { dx: dx + snap.dx, dy: dy + snap.dy, guides: snap.guides };
}

/** Moves a resize pointer so the dragged edges land on nearby guides; expects an unrotated box. */
export function snapResizePointer(options: ResizeSnapOptions): {
  pointer: CanvasPoint;
  guides: SnapGuide[];
} {
  const { resize, scale } = options;
  const { handle, aspect } = resize;
  const draggedCorner = (box: WorldRect): CanvasPoint => ({
    x: handle.x === 1 ? box.x + box.width : box.x,
    y: handle.y === 1 ? box.y + box.height : box.y,
  });

  const box = resizeRotatedShape(resize);
  const corner = draggedCorner(box);
  const snap = snapRectToGuides({
    guides: nearbySnapGuides(options, box).filter((guide) => handle[guide.axis] !== 0),
    bounds: { ...corner, width: 0, height: 0 },
    threshold: SNAP_THRESHOLD_PX / scale,
  });
  if (snap.guides.length === 0) return { pointer: resize.pointer, guides: [] };

  let { dx, dy } = snap;
  if (aspect && handle.x !== 0 && handle.y !== 0) {
    // A locked ratio leaves one free axis, so the closer guide drives the other edge.
    const slope = (handle.x * handle.y) / aspect;
    const snapsX = snap.guides.some((guide) => guide.axis === "x");
    const snapsY = snap.guides.some((guide) => guide.axis === "y");
    if (snapsX && (!snapsY || Math.abs(dx) <= Math.abs(dy))) dy = dx * slope;
    else dx = dy / slope;
  }

  const pointer = { x: corner.x + dx, y: corner.y + dy };
  const snapped = draggedCorner(resizeRotatedShape({ ...resize, pointer }));
  return {
    pointer,
    guides: snap.guides.filter(
      (guide) =>
        Math.abs(guide.value - snapped[guide.axis]) <= SNAP_GUIDE_DISTANCE_EPSILON,
    ),
  };
}

function rectsOverlap(a: WorldRect, b: WorldRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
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
