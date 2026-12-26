import { iconMarkup } from "#canvas-lib/icons.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import { fillPath } from "#canvas-lib/render/paths.ts";
import { drawRoundedRect, rectQuad } from "#canvas-lib/render/primitives.ts";
import {
  dashPattern,
  distanceToPolyline,
  insetPolyline,
  type LineEnd,
  type LineGeometry,
  lineEnd,
  lineHead,
  lineLabelCenter,
  lineStyle,
  lineVia,
  resolveLine,
} from "#canvas-lib/render/shapeGeometry.ts";
import {
  drawTextField,
  drawTextLayout,
  lineLayout,
  middlePlacement,
} from "#canvas-lib/render/text.ts";
import type { TextStyle } from "#canvas-lib/render/textLayout.ts";
import {
  type FillPath,
  flatteningTolerance,
  polygonBounds,
  strokePath,
} from "#canvas-lib/render/vector.ts";
import { type CanvasGpu, parseColor } from "#canvas-lib/render/webgl.ts";
import type {
  CanvasExtensionHost,
  CanvasHitTestHelpers,
  CanvasPaintHelpers,
  CanvasPoint,
  CanvasPointerGestureHandlers,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement, CanvasTool } from "#canvas-lib/runtime/extensionApi.ts";
import { STROKE_COLORS } from "./outline.ts";

const HIT_SLOP = 6;
const END_SLOP = 9;
const LABEL_WIDTH = 240;

function geometry(shape: CanvasShape): LineGeometry {
  const resolved = shape.derived?.geometry as LineGeometry | undefined;
  if (!resolved) throw new Error(`Line ${shape.id} was not resolved`);
  return resolved;
}

function labelStyle(shape: CanvasShape, color: string): TextStyle {
  return { face: "regular", size: lineStyle(shape.data).fontSize, color };
}

function labelText(shape: CanvasShape) {
  return typeof shape.data.text === "string" ? shape.data.text : "";
}

const linePaths = new Map<string, FillPath>();
const shapeLines = new WeakMap<CanvasShape, { tolerance: number; path: FillPath }>();

/** The line with its heads relative to its first point, shared by all lines that look the same. */
function linePath(shape: CanvasShape, scale: number): FillPath {
  const tolerance = flatteningTolerance(scale);
  const known = shapeLines.get(shape);
  if (known?.tolerance === tolerance) return known.path;
  const { points, start, end } = geometry(shape);
  const { width, dash, start: startHead, end: endHead } = lineStyle(shape.data);
  const local = points.map((point) => ({
    x: Math.round((point.x - points[0].x) * 1000) / 1000,
    y: Math.round((point.y - points[0].y) * 1000) / 1000,
  }));
  const key = JSON.stringify([tolerance, width, dash, startHead, endHead, local]);
  const path = remembered(linePaths, key, 4096, (): FillPath => {
    const heads = [
      lineHead(startHead, { at: local[0], direction: start.direction }, width),
      lineHead(
        endHead,
        { at: local[local.length - 1], direction: end.direction },
        width,
      ),
    ];
    const stroke = (points: CanvasPoint[], pattern: [number, number] | null) =>
      strokePath([{ points, closed: false }], {
        width,
        join: "round",
        pattern,
        tolerance,
      }).rings;
    return {
      rings: [
        ...stroke(
          insetPolyline(local, heads[0].inset, heads[1].inset),
          dashPattern(dash, width),
        ),
        ...heads.flatMap((head) => (head.stroke ? stroke(head.stroke, null) : [])),
        ...heads.flatMap((head) => (head.fill ? [head.fill] : [])),
      ],
      rule: "union",
    };
  });
  shapeLines.set(shape, { tolerance, path });
  return path;
}

function paintLine(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const { points } = geometry(shape);
  const color = parseColor(lineStyle(shape.data).color);
  fillPath(gpu, linePath(shape, helpers.scale), points[0], color);

  const text = labelText(shape);
  const edit = helpers.textEdit(shape.id);
  if (!text && !edit) return;
  const textColor = helpers.color("--canvas-text");
  const measured = lineLayout(
    text || " ",
    labelStyle(shape, textColor),
    helpers.invalidate,
    LABEL_WIDTH,
  );
  const mid = lineLabelCenter(
    points,
    lineStyle(shape.data).labelAt,
    measured ?? { width: 0, height: 0 },
  );
  const at = {
    x: mid.x * helpers.scale + helpers.dx,
    y: mid.y * helpers.scale + helpers.dy,
  };
  if (edit) {
    const style = {
      ...labelStyle(shape, textColor),
      size: lineStyle(shape.data).fontSize * helpers.scale,
    };
    const width = lineLayout(edit.value || " ", style, helpers.invalidate)?.width ?? 0;
    drawTextField(gpu, edit, style, { x: at.x - width / 2, y: at.y }, helpers.invalidate);
    return;
  }
  const layout = lineLayout(
    text,
    labelStyle(shape, textColor),
    helpers.invalidate,
    LABEL_WIDTH,
  );
  if (!layout) return;
  const pad = 4 * helpers.scale;
  const width = layout.width * helpers.scale;
  const height = layout.height * helpers.scale;
  drawRoundedRect(
    gpu,
    rectQuad(
      at.x - width / 2 - pad,
      at.y - height / 2 - pad / 2,
      width + pad * 2,
      height + pad,
    ),
    {
      radius: 4 * helpers.scale,
      fill: parseColor(helpers.color("--canvas-bg")),
    },
  );
  drawTextLayout(
    gpu,
    layout,
    middlePlacement(layout, { x: at.x - width / 2, y: at.y }, helpers.scale),
  );
}

function hitTestLine(
  shape: CanvasShape,
  world: CanvasPoint,
  helpers: CanvasHitTestHelpers,
) {
  const { points } = geometry(shape);
  const screen = helpers.worldToScreen(world);
  const onScreen = points.map(helpers.worldToScreen);
  const near = (point: CanvasPoint) =>
    Math.hypot(point.x - screen.x, point.y - screen.y) <= END_SLOP;
  if (near(onScreen[0])) return "start";
  if (near(onScreen[onScreen.length - 1])) return "end";
  const scale =
    helpers.worldToScreen({ x: 1, y: 0 }).x - helpers.worldToScreen({ x: 0, y: 0 }).x;
  const slop = HIT_SLOP + (lineStyle(shape.data).width * scale) / 2;
  if (distanceToPolyline(screen, onScreen) <= slop) return "body";
  const label = lineLayout(
    labelText(shape),
    labelStyle(shape, "#000"),
    () => {},
    LABEL_WIDTH,
  );
  if (label && labelText(shape)) {
    const mid = helpers.worldToScreen(
      lineLabelCenter(points, lineStyle(shape.data).labelAt, label),
    );
    const half = { x: (label.width / 2 + 4) * scale, y: (label.height / 2 + 2) * scale };
    if (Math.abs(mid.x - screen.x) <= half.x && Math.abs(mid.y - screen.y) <= half.y)
      return "body";
  }
  return null;
}

function endAt(
  host: CanvasExtensionHost,
  id: string,
  at: CanvasPoint,
  other?: string,
): LineEnd {
  const target = host.shapeAt(at, id);
  host.setTargetHighlight(target && target.id !== other ? target.id : null);
  if (!target || target.id === other) return { x: at.x, y: at.y };
  return { x: at.x, y: at.y, shape: target.id };
}

function dragEnd(
  shape: CanvasShape,
  host: CanvasExtensionHost,
  which: "start" | "end",
): CanvasPointerGestureHandlers {
  const otherKey = which === "start" ? "end" : "start";
  const other = lineEnd(shape.data[otherKey]).shape;
  const finish = () => host.setTargetHighlight(null);
  return {
    onMove: ({ world }) =>
      host.updateData(shape.id, { [which]: endAt(host, shape.id, world, other) }),
    onEnd: finish,
    onCancel: finish,
  };
}

function settledEnds(shape: CanvasShape) {
  const { points } = geometry(shape);
  const settle = (value: unknown, at: CanvasPoint): LineEnd => ({
    ...lineEnd(value),
    x: at.x,
    y: at.y,
  });
  return {
    start: settle(shape.data.start, points[0]),
    end: settle(shape.data.end, points[points.length - 1]),
  };
}

export const CanvasLine = CanvasElement.create({
  name: "line",

  addDefaults() {
    return {
      size: { width: 1, height: 1 },
      minSize: { width: 0, height: 0 },
      style: { color: "#334155" },
      data: {
        start: { x: 0, y: 0 },
        end: { x: 160, y: 0 },
        route: "straight",
        endHead: "arrow",
        startHead: "none",
        text: "",
      },
    };
  },

  addRender() {
    return {
      paint: paintLine,
      hitTest: hitTestLine,
      cursor: (_shape, region) => (region === "body" ? "move" : "crosshair"),
      handles: (shape) => {
        const { points } = geometry(shape);
        return [points[0], points[points.length - 1]];
      },
    };
  },

  addBehavior() {
    return {
      transform: {
        move: true,
        resize: "box" as const,
        rotate: false,
        handles: "none" as const,
      },
      press: (_shape, region) =>
        region === "start" || region === "end" ? "grab" : "drag",
      resolve: (shape, lookup) => {
        const resolved = resolveLine(shape.data, lookup, 0.5);
        const style = lineStyle(shape.data);
        const pad = 8 + style.width * 3;
        const bounds = polygonBounds([resolved.points]);
        return {
          ...shape,
          frame: {
            x: bounds.x - pad,
            y: bounds.y - pad,
            width: bounds.width + pad * 2,
            height: bounds.height + pad * 2,
            rotation: 0,
          },
          derived: { geometry: resolved },
        };
      },
      rebind: (shape, copies) => {
        const ends = settledEnds(shape);
        const follow = (end: LineEnd) => {
          const copy = end.shape && copies.get(end.shape);
          return copy ? { ...end, shape: copy } : { x: end.x, y: end.y };
        };
        return { start: follow(ends.start), end: follow(ends.end) };
      },
      reshape: (shape, map) => {
        const ends = settledEnds(shape);
        const move = (end: LineEnd) => (end.shape ? end : { ...end, ...map(end) });
        return {
          start: move(ends.start),
          end: move(ends.end),
          ...(Array.isArray(shape.data.via) ? { via: lineVia(shape.data).map(map) } : {}),
        };
      },
    };
  },

  addEvents() {
    return {
      grab: (shape, host, region) =>
        dragEnd(shape, host, region === "start" ? "start" : "end"),
      doubleClick: (shape, host) =>
        host.editText({
          shapeId: shape.id,
          field: "text",
          label: "Label",
          value: labelText(shape),
          commit: (text) => host.updateData(shape.id, { text }),
        }),
    };
  },

  addProperties() {
    return [
      {
        kind: "swatches",
        id: "stroke",
        label: "Color",
        options: STROKE_COLORS.filter((color) => color !== "transparent"),
        default: "#334155",
      },
      {
        kind: "select",
        id: "route",
        label: "Route",
        options: [
          { value: "straight", label: "Straight", icon: iconMarkup("route-straight") },
          { value: "elbow", label: "Elbow", icon: iconMarkup("route-elbow") },
          { value: "curve", label: "Curve", icon: iconMarkup("route-curve") },
        ],
        default: "straight",
      },
      {
        kind: "select",
        id: "endHead",
        label: "End",
        showLabel: true,
        options: [
          { value: "none", label: "None", icon: iconMarkup("line-solid") },
          { value: "arrow", label: "Arrow", icon: iconMarkup("end-arrow") },
          { value: "triangle", label: "Triangle", icon: iconMarkup("end-triangle") },
          { value: "circle", label: "Circle", icon: iconMarkup("end-circle") },
        ],
        default: "arrow",
      },
      {
        kind: "select",
        id: "startHead",
        label: "Start",
        showLabel: true,
        options: [
          { value: "none", label: "None", icon: iconMarkup("line-solid") },
          { value: "arrow", label: "Arrow", icon: iconMarkup("start-arrow") },
          { value: "triangle", label: "Triangle", icon: iconMarkup("start-triangle") },
          { value: "circle", label: "Circle", icon: iconMarkup("start-circle") },
        ],
        default: "none",
      },
      {
        kind: "select",
        id: "strokeWidth",
        label: "Width",
        showValue: true,
        options: [
          { value: 1, label: "Thin", icon: iconMarkup("line-thin") },
          { value: 2, label: "Medium", icon: iconMarkup("line-medium") },
          { value: 4, label: "Thick", icon: iconMarkup("line-thick") },
        ],
        default: 2,
      },
      {
        kind: "select",
        id: "dash",
        label: "Style",
        showValue: true,
        options: [
          { value: "solid", label: "Solid", icon: iconMarkup("line-solid") },
          { value: "dashed", label: "Dashed", icon: iconMarkup("line-dashed") },
          { value: "dotted", label: "Dotted", icon: iconMarkup("line-dotted") },
        ],
        default: "solid",
      },
    ] as const;
  },
});

export const LineTool = CanvasTool.create({
  name: "line",
  shortcut: "A",
  toolbar: { label: "Arrow", icon: iconMarkup("arrow-tool") },
  onPointerDown(at, event, ctx) {
    const id = `shape-${crypto.randomUUID()}`;
    const start = endAt(ctx.host, id, at);
    ctx.host.setTargetHighlight(null);
    ctx.insertShape({
      id,
      type: "line",
      frame: { x: at.x, y: at.y, width: 1, height: 1, rotation: 0 },
      style: { color: "#334155" },
      data: { ...CanvasLine.defaults.data, start, end: { x: at.x, y: at.y } },
      updatedAt: Date.now(),
    });
    let moved = false;
    const finish = (world: CanvasPoint | null) => {
      ctx.host.setTargetHighlight(null);
      if (!moved) {
        ctx.host.updateData(id, { end: { x: at.x + 160, y: at.y } });
      } else if (world) {
        ctx.host.updateData(id, { end: endAt(ctx.host, id, world, start.shape) });
        ctx.host.setTargetHighlight(null);
      }
      ctx.setActiveTool("select");
    };
    ctx.beginPointerGesture(event, {
      onMove: ({ world }) => {
        if (Math.hypot(world.x - at.x, world.y - at.y) * ctx.viewportScale() < 4) return;
        moved = true;
        ctx.host.updateData(id, { end: endAt(ctx.host, id, world, start.shape) });
      },
      onEnd: ({ world }) => finish(world),
      onCancel: () => finish(null),
    });
    event.preventDefault();
  },
});
