import { iconMarkup } from "#canvas-lib/icons.ts";
import { fillPath } from "#canvas-lib/render/paths.ts";
import {
  dashPattern,
  geoOutline,
  nodesToWorld,
  outlineStyle,
} from "#canvas-lib/render/shapeGeometry.ts";
import {
  distanceToSegment,
  flattenPath,
  pointInPolygon,
  strokePath,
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

export function outlineWorld(shape: CanvasShape, tolerance: number) {
  const style = outlineStyle(shape);
  const outline = geoOutline(style.kind, shape.frame, shape.data);
  const flat = (nodes: Parameters<typeof nodesToWorld>[1], closed: boolean) =>
    flattenPath(nodesToWorld(shape.frame, nodes), closed, tolerance);
  return {
    style,
    tolerance,
    body: { points: flat(outline.nodes, outline.closed), closed: outline.closed },
    details: outline.details.map((detail) => ({
      points: flat(detail.nodes, detail.closed),
      closed: detail.closed,
    })),
  };
}

export function strokeOutline(
  gpu: CanvasGpu,
  { style, body, details, tolerance }: ReturnType<typeof outlineWorld>,
) {
  if (style.strokeWidth > 0 && style.stroke !== "transparent") {
    fillPath(
      gpu,
      strokePath([body, ...details], {
        width: style.strokeWidth,
        join: style.kind === "ellipse" ? "round" : "miter",
        pattern: dashPattern(style.dash, style.strokeWidth),
        tolerance,
      }),
      parseColor(style.stroke),
    );
  }
}

export function hitTestOutline(
  shape: CanvasShape,
  world: CanvasPoint,
  helpers: CanvasHitTestHelpers,
) {
  const screenTolerance =
    helpers.worldToScreen({ x: 1, y: 0 }).x - helpers.worldToScreen({ x: 0, y: 0 }).x;
  const tolerance = 0.5 / Math.max(screenTolerance, 1e-6);
  const { style, body } = outlineWorld(shape, tolerance);
  if (body.closed && pointInPolygon(world, body.points)) return "body";
  const screen = helpers.worldToScreen(world);
  const slop = HIT_SLOP + (style.strokeWidth * screenTolerance) / 2;
  const points = body.points.map(helpers.worldToScreen);
  const count = body.closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    if (distanceToSegment(screen, points[i], points[(i + 1) % points.length]) <= slop) {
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

export function outlineHandles(shape: CanvasShape): CanvasEditHandle[] {
  const handles: CanvasEditHandle[] = [];
  if (outlineStyle(shape).kind === "rect") {
    handles.push({
      id: "radius",
      label: "Corner radius",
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
      offset: { x: 14, y: 14 },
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
      options: STROKE_COLORS,
      default: stroke,
    },
    {
      kind: "select",
      id: "dash",
      label: "Outline",
      showValue: true,
      options: [
        { value: "solid", label: "Solid", icon: iconMarkup("line-solid") },
        { value: "dashed", label: "Dashed", icon: iconMarkup("line-dashed") },
        { value: "dotted", label: "Dotted", icon: iconMarkup("line-dotted") },
      ],
      default: "solid",
    },
  ] as const;
}
