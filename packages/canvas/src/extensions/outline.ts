import { rotatedShapeBounds } from "#canvas-lib/geometry.ts";
import { iconMarkup } from "#canvas-lib/icons.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import { blurBackdrop } from "#canvas-lib/render/backdrop.ts";
import { type FillPaint, fillOpacity } from "#canvas-lib/render/gradient.ts";
import { fillPath } from "#canvas-lib/render/paths.ts";
import { drawShadow } from "#canvas-lib/render/shadow.ts";
import {
  dashPattern,
  type GeoStyle,
  geoOutline,
  nodesToWorld,
  outlineStyle,
  shapeShadow,
} from "#canvas-lib/render/shapeGeometry.ts";
import {
  distanceToSegment,
  type FillPath,
  flattenPath,
  flatteningTolerance,
  pointInPolygon,
  strokePath,
  type VectorNode,
} from "#canvas-lib/render/vector.ts";
import { type CanvasGpu, parseColor } from "#canvas-lib/render/webgl.ts";
import type {
  CanvasEditHandle,
  CanvasHitTestHelpers,
  CanvasPoint,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";

const HIT_SLOP = 6;

/** Distance from the corner to the 45° point of the corner arc, per radius px. */
const RADIUS_HANDLE_INSET = 1 - Math.SQRT1_2;

interface OutlineGeometry {
  points: CanvasPoint[];
  closed: boolean;
  fill: FillPath;
  stroke: FillPath | null;
}

export interface ShapeOutline extends OutlineGeometry {
  /** Equal for outlines of equal geometry. */
  key: string;
  style: GeoStyle;
  tolerance: number;
}

const geometries = new Map<string, OutlineGeometry>();
const outlines = new WeakMap<CanvasShape, ShapeOutline>();

function outlineGeometry(
  shape: CanvasShape,
  style: GeoStyle,
  tolerance: number,
): OutlineGeometry {
  const frame = { ...shape.frame, x: 0, y: 0 };
  const outline = geoOutline(style.kind, frame, shape.data);
  const flat = (line: { nodes: VectorNode[]; closed: boolean }) => ({
    points: flattenPath(nodesToWorld(frame, line.nodes), line.closed, tolerance),
    closed: line.closed,
  });
  const body = flat(outline);
  return {
    ...body,
    fill: { rings: [body.points], rule: "nonzero" },
    stroke:
      style.strokeWidth > 0
        ? strokePath([body, ...outline.details.map(flat)], {
            width: style.strokeWidth,
            join: style.kind === "ellipse" ? "round" : "miter",
            pattern: dashPattern(style.dash, style.strokeWidth),
            tolerance,
          })
        : null,
  };
}

/** The outline relative to the frame's position, shared by all shapes that look the same. */
export function shapeOutline(shape: CanvasShape, scale: number): ShapeOutline {
  const tolerance = flatteningTolerance(scale);
  const known = outlines.get(shape);
  if (known?.tolerance === tolerance) return known;
  const style = outlineStyle(shape);
  const { width, height, rotation } = shape.frame;
  const key = JSON.stringify([
    tolerance,
    width,
    height,
    rotation,
    style.kind,
    style.radius,
    style.strokeWidth,
    style.dash,
    style.kind === "path" ? [shape.data.points, shape.data.closed] : null,
  ]);
  const geometry = remembered(geometries, key, 4096, () =>
    outlineGeometry(shape, style, tolerance),
  );
  const outline = { ...geometry, key, style, tolerance };
  outlines.set(shape, outline);
  return outline;
}

/** Paints the shape's shadow, which its outline casts alone when nothing fills it. */
export function shadowOutline(
  gpu: CanvasGpu,
  shape: CanvasShape,
  { key, closed, fill, stroke, style }: ShapeOutline,
  filled: boolean,
) {
  const shadow = shapeShadow(shape.data);
  if (!shadow) return;
  const body = closed && filled ? fill : null;
  const line = parseColor(style.stroke)[3] > 0 ? stroke : null;
  const paths = [body, line].filter((path) => path !== null);
  const parts = `${body ? "fill" : ""}${line ? "stroke" : ""}`;
  drawShadow(gpu, `${key}|${parts}`, paths, body, shape.frame, shadow);
}

export function strokeOutline(
  gpu: CanvasGpu,
  shape: CanvasShape,
  { style, stroke }: ShapeOutline,
) {
  if (stroke) fillPath(gpu, stroke, shape.frame, parseColor(style.stroke));
}

/** Paints a shape as a surface: its shadow, the blur behind it, its fill and its outline. */
export function paintSurface(
  gpu: CanvasGpu,
  shape: CanvasShape,
  fill: FillPaint,
  scale: number,
) {
  const outline = shapeOutline(shape, scale);
  const opacity = fillOpacity(fill);
  shadowOutline(gpu, shape, outline, opacity.max > 0);
  if (outline.closed) {
    const { blur } = outline.style;
    if (blur > 0 && opacity.min < 1) blurBackdrop(gpu, outline.fill, shape.frame, blur);
    fillPath(gpu, outline.fill, shape.frame, fill);
  }
  strokeOutline(gpu, shape, outline);
}

export function hitTestOutline(
  shape: CanvasShape,
  world: CanvasPoint,
  helpers: CanvasHitTestHelpers,
) {
  const scale =
    helpers.worldToScreen({ x: 1, y: 0 }).x - helpers.worldToScreen({ x: 0, y: 0 }).x;
  const { kind, strokeWidth } = outlineStyle(shape);
  const slop = HIT_SLOP / scale + strokeWidth / 2;
  if (kind !== "path") {
    const box = rotatedShapeBounds(shape.frame);
    const near =
      world.x >= box.x - slop &&
      world.y >= box.y - slop &&
      world.x <= box.x + box.width + slop &&
      world.y <= box.y + box.height + slop;
    if (!near) return null;
  }
  const { points, closed } = shapeOutline(shape, scale);
  const local = { x: world.x - shape.frame.x, y: world.y - shape.frame.y };
  if (closed && pointInPolygon(local, points)) return "body";
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    if (distanceToSegment(local, points[i], points[(i + 1) % points.length]) <= slop) {
      return "body";
    }
  }
  return null;
}

export const SHAPE_KINDS = [
  { value: "rect", label: "Rectangle", icon: iconMarkup("geo-rect") },
  { value: "ellipse", label: "Ellipse", icon: iconMarkup("geo-ellipse") },
  { value: "diamond", label: "Diamond", icon: iconMarkup("geo-diamond") },
  { value: "triangle", label: "Triangle", icon: iconMarkup("geo-triangle") },
  { value: "hexagon", label: "Hexagon", icon: iconMarkup("geo-hexagon") },
  {
    value: "parallelogram",
    label: "Parallelogram",
    icon: iconMarkup("geo-parallelogram"),
  },
  { value: "star", label: "Star", icon: iconMarkup("geo-star") },
  { value: "cylinder", label: "Cylinder", icon: iconMarkup("geo-cylinder") },
] as const;

export const STROKE_COLORS = [
  "#334155",
  "#111827",
  "#2563eb",
  "#16a34a",
  "#d97706",
  "#dc2626",
  "#7c3aed",
  "transparent",
] as const;

/** Below this the handles cover the shape they belong to. */
const MIN_HANDLE_DISPLAY_SIZE = 40;

export function outlineHandles(
  shape: CanvasShape,
  radiusOffset = 14,
): CanvasEditHandle[] {
  const handles: CanvasEditHandle[] = [];
  if (outlineStyle(shape).kind === "rect") {
    handles.push({
      id: "radius",
      label: "Corner radius",
      minDisplaySize: MIN_HANDLE_DISPLAY_SIZE,
      at: (current) => {
        const inset =
          Math.min(
            outlineStyle(current).radius,
            current.frame.width / 2,
            current.frame.height / 2,
          ) * RADIUS_HANDLE_INSET;
        return {
          x: inset / current.frame.width,
          y: inset / current.frame.height,
        };
      },
      drag: () => ({ x: RADIUS_HANDLE_INSET, y: RADIUS_HANDLE_INSET }),
      offset: { x: radiusOffset, y: radiusOffset },
      cursor: "ew-resize",
      value: (current) => outlineStyle(current).radius,
      min: 0,
      max: (current) => Math.min(current.frame.width, current.frame.height) / 2,
      step: 1,
      precision: 0,
      unit: "px",
      apply: (current, value, host) =>
        host.updateData(current.id, { radius: Math.round(value) }),
    });
  }
  handles.push({
    id: "strokeWidth",
    label: "Outline width",
    minDisplaySize: MIN_HANDLE_DISPLAY_SIZE,
    show: (current) => outlineStyle(current).stroke !== "transparent",
    at: () => ({ x: 1, y: 0.5 }),
    offset: { x: 16, y: 0 },
    cursor: "ew-resize",
    value: (current) => outlineStyle(current).strokeWidth,
    min: 0,
    max: 48,
    step: 1,
    precision: 0,
    unit: "px",
    apply: (current, value, host) =>
      host.updateData(current.id, { strokeWidth: Math.round(value) }),
  });
  return handles;
}

export function blurProperty(fillOf: (shape: CanvasShape) => FillPaint) {
  return {
    kind: "number",
    id: "blur",
    label: "Background blur",
    icon: iconMarkup("blur"),
    min: 0,
    max: 200,
    unit: "px",
    default: 0,
    when: (shape: CanvasShape) => fillOpacity(fillOf(shape)).min < 1,
    row: "Blur",
  } as const;
}

export function outlineProperties(stroke: string) {
  return [
    {
      kind: "select",
      id: "kind",
      label: "Shape",
      options: SHAPE_KINDS,
      default: "rect",
    },
    {
      kind: "swatches",
      id: "stroke",
      label: "Outline",
      ring: true,
      row: "Outline",
      options: STROKE_COLORS,
      default: stroke,
    },
    {
      kind: "select",
      id: "dash",
      label: "Outline",
      showValue: true,
      row: "Outline",
      options: [
        { value: "solid", label: "Solid", icon: iconMarkup("line-solid") },
        { value: "dashed", label: "Dashed", icon: iconMarkup("line-dashed") },
        { value: "dotted", label: "Dotted", icon: iconMarkup("line-dotted") },
      ],
      default: "solid",
    },
    {
      kind: "number",
      id: "strokeWidth",
      label: "Outline width",
      icon: iconMarkup("line-medium"),
      min: 0,
      max: 48,
      unit: "px",
      default: 2,
      when: (shape: CanvasShape) => outlineStyle(shape).stroke !== "transparent",
      panelOnly: true,
      row: "Outline",
    },
    {
      kind: "number",
      id: "radius",
      label: "Corner radius",
      icon: iconMarkup("geo-rect"),
      min: 0,
      max: 1000,
      unit: "px",
      default: 0,
      when: (shape: CanvasShape) => outlineStyle(shape).kind === "rect",
      panelOnly: true,
      row: "Corners",
    },
    { kind: "shadow", id: "shadow", label: "Shadow", icon: iconMarkup("shadow") },
  ] as const;
}
