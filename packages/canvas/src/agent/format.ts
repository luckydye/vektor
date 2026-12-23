import type { SceneShape } from "#canvas-lib/raster/scene.ts";
import { layoutMarkdown } from "#canvas-lib/raster/text.ts";
import type { Font } from "#canvas-lib/render/font.ts";
import type { FontFace } from "#canvas-lib/render/fonts.ts";
import { FREEHAND_STYLE } from "#canvas-lib/render/freehand.ts";
import {
  DEFAULT_GRADIENT,
  type ShapeGradient,
  shapeGradient,
} from "#canvas-lib/render/gradient.ts";
import {
  DEFAULT_SHADOW,
  GEO_KINDS,
  GEO_PARAGRAPH_GAP,
  type GeoKind,
  type GeoStyle,
  geoLabelBox,
  geoStyle,
  IMAGE_SHAPES,
  imageCrop,
  type LineEnd,
  lineEnd,
  lineLabelCenter,
  lineStyle,
  lineVia,
  outlineStyle,
  resolveLine,
  type ShapeShadow,
  shapeShadow,
} from "#canvas-lib/render/shapeGeometry.ts";
import { parseColor } from "#canvas-lib/render/webgl.ts";
import { layoutChart } from "./chart.ts";
import { layoutDiagram, sizeForText } from "./layout.ts";
import {
  contains,
  overlap,
  parentFrames,
  type Rect,
  type StoredShape,
  type StoredSnapshot,
  sceneShapes,
  shapeBounds,
} from "./model.ts";

type AgentElement = Record<string, unknown> & { id: string; type: string };

const SLIDE = { width: 1920, height: 1080, gap: 200 };
const SLIDE_TITLE = { x: 120, y: 90, w: 1680, fontSize: 64 };
const TEXT_DEFAULT_SIZE = 24;
const round = (value: number) => Math.round(value * 10) / 10;

function agentType(shape: SceneShape): string {
  if (shape.type === "section") return shape.data.slide === true ? "slide" : "frame";
  if (shape.type === "line") {
    return lineStyle(shape.data).end === "none" && lineStyle(shape.data).start === "none"
      ? "line"
      : "arrow";
  }
  if (shape.type !== "geo") return shape.type;
  const style = geoStyle(shape.data);
  if (
    style.kind === "rect" &&
    shape.style.color === "transparent" &&
    !shape.data.gradient &&
    style.strokeWidth === 0
  )
    return "text";
  return style.kind;
}

function describeEnd(end: LineEnd, origin: { x: number; y: number }) {
  if (!end.shape) return [round(end.x - origin.x), round(end.y - origin.y)];
  return end.anchor ? { id: end.shape, anchor: [end.anchor.x, end.anchor.y] } : end.shape;
}

function describeShape(shape: SceneShape, parent: SceneShape | undefined): AgentElement {
  const origin = parent ? { x: parent.frame.x, y: parent.frame.y } : { x: 0, y: 0 };
  const type = agentType(shape);
  const element: AgentElement = { id: shape.id, type };
  if (parent) element.in = parent.id;
  const data = shape.data;
  if (typeof data.group === "string") element.group = data.group;
  if (shape.type === "line") {
    const style = lineStyle(data);
    element.from = describeEnd(lineEnd(data.start), origin);
    element.to = describeEnd(lineEnd(data.end), origin);
    const via = lineVia(data);
    if (via.length > 0)
      element.via = via.map((point) => [
        round(point.x - origin.x),
        round(point.y - origin.y),
      ]);
    if (style.route !== "straight") element.route = style.route;
    if (type === "arrow" && !(style.end === "arrow" && style.start === "none")) {
      element.startHead = style.start;
      element.endHead = style.end;
    }
    if (style.color !== "#334155") element.stroke = style.color;
    if (style.width !== 2) element.strokeWidth = style.width;
    if (style.dash !== "solid") element.dash = style.dash;
    if (typeof data.text === "string" && data.text) element.label = data.text;
    if (style.labelAt !== 0.5) element.labelAt = style.labelAt;
    if (style.fontSize !== 14) element.fontSize = style.fontSize;
    return element;
  }
  Object.assign(element, {
    x: round(shape.frame.x - origin.x),
    y: round(shape.frame.y - origin.y),
    w: round(shape.frame.width),
    h: round(shape.frame.height),
  });
  if (shape.frame.rotation) element.rotation = shape.frame.rotation;
  if (shape.type === "section") {
    element.title = data.text ?? "";
    if (typeof data.background === "string") element.background = data.background;
    if (shape.style.color !== "transparent") element.fill = shape.style.color;
    if (data.clip === true) element.clip = true;
    return element;
  }
  if (typeof data.text === "string" && data.text) element.text = data.text;
  if (shape.type === "geo") {
    const style = geoStyle(data);
    if (type !== "text") {
      element.fill = shape.style.color;
      if (data.gradient) element.gradient = shapeGradient(data);
      if (style.stroke !== "#334155") element.stroke = style.stroke;
      if (style.strokeWidth !== 2) element.strokeWidth = style.strokeWidth;
      if (data.shadow) element.shadow = shapeShadow(data);
    }
    if (style.kind === "path") {
      element.points = (Array.isArray(data.points) ? data.points : []).map((point) => {
        const { x, y } = point as { x: number; y: number };
        return [round(x * shape.frame.width), round(y * shape.frame.height)];
      });
      if (data.closed === false) element.closed = false;
    }
    if (style.dash !== "solid") element.dash = style.dash;
    if (style.radius) element.radius = style.radius;
    if (style.blur) element.blur = style.blur;
    if (style.fontSize !== (type === "text" ? TEXT_DEFAULT_SIZE : 18))
      element.fontSize = style.fontSize;
    if (style.padding !== (type === "text" ? 0 : 12)) element.padding = style.padding;
    if (style.textColor) element.textColor = style.textColor;
    if (style.align !== (type === "text" ? "start" : "center"))
      element.align = style.align;
    if (style.valign !== (type === "text" ? "top" : "middle"))
      element.valign = style.valign;
    return element;
  }
  if (shape.type === "image") {
    const style = outlineStyle(shape);
    if (style.kind !== "rect") element.shape = style.kind;
    if (style.stroke !== "transparent") {
      element.stroke = style.stroke;
      element.strokeWidth = style.strokeWidth;
    }
    if (style.dash !== "solid") element.dash = style.dash;
    if (style.radius) element.radius = style.radius;
    if (data.shadow) element.shadow = shapeShadow(data);
    if (data.crop) {
      const { x, y, width, height } = imageCrop(data);
      element.crop = [x, y, width, height].map((value) => Math.round(value * 1e4) / 1e4);
    }
  }
  if (shape.type === "text" && Number(data.fontScale) && Number(data.fontScale) !== 1) {
    element.fontSize = round(15 * Number(data.fontScale));
  }
  for (const key of ["src", "url", "title", "documentId", "filename"]) {
    if (typeof data[key] === "string") element[key] = data[key];
  }
  if (shape.type === "page" && typeof data.documentId === "string") {
    element.commit = data.commit ?? null;
    element.path = data.path ?? "index.html";
  }
  if (shape.type === "model") {
    if (typeof data.yaw === "number") element.yaw = round(data.yaw);
    if (typeof data.pitch === "number") element.pitch = round(data.pitch);
  }
  return element;
}

export function describeCanvas(
  snapshot: StoredSnapshot,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const shapes = sceneShapes(snapshot, faces).sort(
    (a, b) =>
      (a.type === "section" ? -1 : 0) - (b.type === "section" ? -1 : 0) || a.z - b.z,
  );
  const byId = new Map(shapes.map((shape) => [shape.id, shape]));
  const parents = parentFrames(shapes);
  const elements: Record<string, unknown>[] = shapes.map((shape) => ({
    ...describeShape(shape, byId.get(parents.get(shape.id) ?? "")),
    kind: "shape",
  }));
  elements.push(
    ...snapshot.strokes.map((stroke) => {
      const points = Array.isArray(stroke.points) ? stroke.points : [];
      const style =
        stroke.style && typeof stroke.style === "object"
          ? (stroke.style as Record<string, unknown>)
          : {};
      return {
        id: String(stroke.id),
        kind: "stroke",
        type: "ink",
        pointCount: points.length,
        ...(typeof style.color === "string" ? { stroke: style.color } : {}),
        ...(typeof style.width === "number" ? { strokeWidth: style.width } : {}),
        ...(typeof style.opacity === "number" ? { opacity: style.opacity } : {}),
        ...(typeof stroke.rotation === "number" ? { rotation: stroke.rotation } : {}),
        ...(stroke.locked === true ? { locked: true } : {}),
      };
    }),
  );
  const all = [
    ...shapes.map((shape) => shapeBounds(shape, (id) => byId.get(id))),
    ...snapshot.strokes.flatMap((stroke) => {
      const bounds = strokeBounds(stroke);
      return bounds ? [bounds] : [];
    }),
  ];
  return {
    elements,
    ...(snapshot.strokes.length > 0 ? { drawings: snapshot.strokes.length } : {}),
    bounds: all.length > 0 ? roundRect(union(all)) : null,
  };
}

function strokeBounds(stroke: Record<string, unknown>): Rect | null {
  const points = Array.isArray(stroke.points) ? stroke.points : [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (!point || typeof point !== "object") continue;
    const { x, y } = point as { x?: unknown; y?: unknown };
    if (typeof x !== "number" || typeof y !== "number") continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function union(rects: readonly Rect[]): Rect {
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  return {
    x,
    y,
    width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y,
  };
}

function roundRect(rect: Rect) {
  return {
    x: round(rect.x),
    y: round(rect.y),
    w: round(rect.width),
    h: round(rect.height),
  };
}

const COMMON = ["id", "type", "in", "x", "y", "w", "h", "rotation"];
const GEO_FIELDS = [
  ...COMMON,
  "text",
  "fill",
  "stroke",
  "strokeWidth",
  "dash",
  "radius",
  "fontSize",
  "textColor",
  "align",
  "valign",
  "padding",
  "blur",
  "shadow",
  "gradient",
];
const ARROW_FIELDS = [
  "id",
  "type",
  "in",
  "from",
  "to",
  "via",
  "route",
  "startHead",
  "endHead",
  "stroke",
  "strokeWidth",
  "dash",
  "label",
  "labelAt",
  "fontSize",
];
const FIELDS: Record<string, readonly string[]> = {
  ...Object.fromEntries(
    GEO_KINDS.map((kind) => [
      kind,
      kind === "path" ? [...GEO_FIELDS, "points", "closed"] : GEO_FIELDS,
    ]),
  ),
  circle: GEO_FIELDS,
  text: [
    ...COMMON,
    "text",
    "fontSize",
    "textColor",
    "align",
    "valign",
    "fill",
    "stroke",
    "strokeWidth",
    "dash",
    "radius",
    "padding",
    "blur",
  ],
  frame: [...COMMON, "title", "fill", "background", "clip"],
  slide: [...COMMON, "title", "fill", "background", "clip"],
  line: ARROW_FIELDS,
  arrow: ARROW_FIELDS,
  image: [
    ...COMMON,
    "src",
    "alt",
    "shape",
    "stroke",
    "strokeWidth",
    "dash",
    "radius",
    "crop",
    "shadow",
  ],
  model: [...COMMON, "src", "filename", "yaw", "pitch"],
  page: [...COMMON, "documentId", "commit", "path", "src", "title"],
};
const OPTIONS: Record<string, readonly (string | number)[]> = {
  dash: ["solid", "dashed", "dotted"],
  shape: IMAGE_SHAPES,
  align: ["start", "center", "end"],
  valign: ["top", "middle", "bottom"],
  route: ["straight", "elbow", "curve"],
  startHead: ["none", "arrow", "triangle", "circle", "diamond"],
  endHead: ["none", "arrow", "triangle", "circle", "diamond"],
};

class CanvasEditError extends Error {}

function fail(message: string): never {
  throw new CanvasEditError(message);
}

function checkFields(spec: Record<string, unknown>, type: string, at: string) {
  const allowed = FIELDS[type];
  if (type === "chart" || type === "diagram")
    fail(`${at}: ${type} is an operation, not a type: {"op": "${type}", …}.`);
  if (!allowed)
    fail(`${at}: unknown type "${type}". Types: ${Object.keys(FIELDS).join(", ")}.`);
  for (const [key, value] of Object.entries(spec)) {
    if (key === "op") continue;
    if (!allowed.includes(key))
      fail(`${at}: "${type}" has no field "${key}". Fields: ${allowed.join(", ")}.`);
    if (OPTIONS[key] && !OPTIONS[key].includes(value as string)) {
      fail(`${at}: ${key} must be one of ${OPTIONS[key].join(", ")}.`);
    }
    if (key === "crop") {
      const [x, y, width, height] = Array.isArray(value) ? value : [];
      const inside = x >= 0 && y >= 0 && x + width <= 1.001 && y + height <= 1.001;
      if (!inside || !(width > 0) || !(height > 0))
        fail(`${at}: crop must be [x, y, w, h] in fractions of the picture, 0 to 1.`);
    }
    if (key === "shadow" && value !== null) {
      const { x = 0, y = 0, blur = 0, color = "#000", ...rest } = Object(value);
      const unknown = Object.keys(rest);
      if (typeof value !== "object" || Array.isArray(value) || unknown.length > 0)
        fail(`${at}: shadow must be {x, y, blur, color}, or null for none.`);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !(blur >= 0))
        fail(`${at}: shadow x, y and blur must be numbers, blur not negative.`);
      try {
        parseColor(color);
      } catch {
        fail(`${at}: shadow color must be a colour like #00000059.`);
      }
    }
    if (key === "gradient" && value !== null) {
      const { type: kind = "linear", color = "", angle = 0, ...rest } = Object(value);
      const unknown = Object.keys(rest);
      if (typeof value !== "object" || Array.isArray(value) || unknown.length > 0)
        fail(`${at}: gradient must be {type, color, angle}, or null for none.`);
      if ((kind !== "linear" && kind !== "radial") || !Number.isFinite(angle))
        fail(`${at}: gradient type must be linear or radial, angle a number.`);
      try {
        if ("color" in Object(value)) parseColor(color);
      } catch {
        fail(`${at}: gradient color must be a colour like #2563eb.`);
      }
    }
    if (["fill", "stroke", "textColor", "background"].includes(key)) {
      if (typeof value !== "string") fail(`${at}: ${key} must be a colour string.`);
      try {
        parseColor(value);
      } catch {
        fail(
          `${at}: ${key} "${value}" is not a colour; use #rrggbb, rgba() or "transparent".`,
        );
      }
    }
    if (
      [
        "x",
        "y",
        "w",
        "h",
        "rotation",
        "strokeWidth",
        "opacity",
        "radius",
        "fontSize",
        "padding",
        "blur",
        "labelAt",
      ].includes(key) &&
      typeof value !== "number"
    ) {
      fail(`${at}: ${key} must be a number.`);
    }
  }
}

interface EditState {
  snapshot: StoredSnapshot;
  faces: ReadonlyMap<FontFace, Font>;
  now: number;
  z: number;
  touched: Set<string>;
  created: string[];
  placed: Map<string, string>;
}

function scene(state: EditState) {
  const shapes = sceneShapes(state.snapshot, state.faces);
  return { shapes, byId: new Map(shapes.map((shape) => [shape.id, shape])) };
}

function stored(state: EditState, id: string): StoredShape {
  const shape = state.snapshot.shapes.find((candidate) => candidate.id === id);
  if (!shape) fail(`No element "${id}". Read the canvas for the current ids.`);
  return shape;
}

function storedInk(state: EditState, id: string): Record<string, unknown> | undefined {
  return state.snapshot.strokes.find((stroke) => stroke.id === id);
}

function parseInkPoints(raw: unknown, at: string) {
  if (!Array.isArray(raw)) fail(`${at}: ink needs points, a list of [x, y] or {x, y}.`);
  const points = raw.flatMap((point) => {
    if (Array.isArray(point)) {
      const [x, y, width] = point;
      return typeof x === "number" && typeof y === "number"
        ? [{ x, y, ...(typeof width === "number" ? { width } : {}) }]
        : [];
    }
    if (point && typeof point === "object") {
      const { x, y, width } = point as Record<string, unknown>;
      return typeof x === "number" && typeof y === "number"
        ? [{ x, y, ...(typeof width === "number" ? { width } : {}) }]
        : [];
    }
    return [];
  });
  if (points.length === 0) fail(`${at}: ink needs at least one [x, y] point.`);
  return points;
}

function setInkStyle(
  style: Record<string, unknown>,
  key: string,
  value: unknown,
  at: string,
) {
  if (key === "stroke" || key === "fill" || key === "color") {
    if (typeof value !== "string") fail(`${at}: ${key} must be a colour string.`);
    try {
      parseColor(value);
    } catch {
      fail(`${at}: ${key} "${value}" is not a colour; use #rrggbb or rgba().`);
    }
    style.color = value;
  } else if (key === "strokeWidth" || key === "width") {
    if (typeof value !== "number") fail(`${at}: ${key} must be a number.`);
    style.width = value;
  } else if (key === "opacity") {
    if (typeof value !== "number") fail(`${at}: opacity must be a number.`);
    style.opacity = value;
  } else {
    fail(
      `${at}: ink drawings only support stroke, strokeWidth and opacity; "${key}" is not available.`,
    );
  }
}

function updateInk(
  state: EditState,
  spec: Record<string, unknown>,
  stroke: Record<string, unknown>,
  at: string,
) {
  const style =
    typeof stroke.style === "object" && stroke.style !== null
      ? (stroke.style as Record<string, unknown>)
      : {};
  let changed = false;
  for (const [key, value] of Object.entries(spec)) {
    if (key === "id" || key === "op") continue;
    if (key === "kind" && (value === "stroke" || value === "shape")) continue;
    if (key === "type" && (value === "ink" || value === "stroke")) continue;
    if (key === "group") continue;
    if (key === "style" && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [styleKey, styleValue] of Object.entries(
        value as Record<string, unknown>,
      )) {
        setInkStyle(style, styleKey, styleValue, at);
      }
      changed = true;
    } else if (
      ["stroke", "fill", "color", "strokeWidth", "width", "opacity"].includes(key)
    ) {
      setInkStyle(style, key, value, at);
      changed = true;
    } else if (key === "points") {
      stroke.points = parseInkPoints(value, at);
      changed = true;
    } else if (key === "rotation") {
      if (typeof value !== "number") fail(`${at}: rotation must be a number.`);
      stroke.rotation = value;
      changed = true;
    } else if (key === "locked") {
      if (typeof value !== "boolean") fail(`${at}: locked must be true or false.`);
      stroke.locked = value;
      changed = true;
    } else {
      fail(
        `${at}: ink drawings only support stroke, strokeWidth, opacity, points, rotation and locked; "${key}" is not available.`,
      );
    }
  }
  if (!changed) fail(`${at}: patch needs at least one field to change.`);
  stroke.style = style;
  stroke.updatedAt = state.now;
  state.touched.add(String(stroke.id));
}

function freshGroup(state: EditState, op: string) {
  const taken = new Set(
    state.snapshot.shapes.flatMap((shape) => [shape.id, String(shape.data.group ?? "")]),
  );
  for (let n = 1; ; n++)
    if (!taken.has(`${op}-${n}`) && !taken.has(`${op}-${n}-label-0`)) return `${op}-${n}`;
}

function freshId(state: EditState, type: string) {
  const taken = new Set([
    ...state.snapshot.shapes.map((shape) => shape.id),
    ...state.snapshot.strokes.map((stroke) => stroke.id),
  ]);
  for (let n = 1; ; n++) if (!taken.has(`${type}-${n}`)) return `${type}-${n}`;
}

function originOf(state: EditState, frameId: unknown, at: string) {
  if (frameId === undefined || frameId === null) return { x: 0, y: 0 };
  if (typeof frameId !== "string") fail(`${at}: in must be a frame id.`);
  const frame = stored(state, frameId);
  if (frame.type !== "section") fail(`${at}: "${frameId}" is not a frame or slide.`);
  return { x: frame.frame.x, y: frame.frame.y };
}

function updateOrigin(
  state: EditState,
  id: string,
  spec: Record<string, unknown>,
  at: string,
) {
  if ("in" in spec) return originOf(state, spec.in, at);
  const { shapes } = scene(state);
  return originOf(state, parentFrames(shapes).get(id), at);
}

function geoText(state: EditState, text: string, style: GeoStyle, width: number) {
  return layoutMarkdown(
    text,
    {
      size: style.fontSize,
      color: "#000",
      align: style.align,
      paragraphGap: GEO_PARAGRAPH_GAP,
    },
    width,
    state.faces,
  );
}

function measureText(
  state: EditState,
  text: string,
  fontSize: number,
  width: number,
  align?: string,
) {
  return layoutMarkdown(
    text,
    { size: fontSize, color: "#000", align: align as "start" },
    width,
    state.faces,
  );
}

function parseEnd(
  state: EditState,
  value: unknown,
  origin: { x: number; y: number },
  at: string,
): LineEnd {
  if (typeof value === "string") {
    stored(state, value);
    return { x: 0, y: 0, shape: value };
  }
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n) => typeof n === "number")
  ) {
    return { x: origin.x + value[0], y: origin.y + value[1] };
  }
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { id?: unknown }).id === "string"
  ) {
    const { id, anchor } = value as { id: string; anchor?: unknown };
    stored(state, id);
    const named: Record<string, [number, number]> = {
      top: [0.5, 0],
      bottom: [0.5, 1],
      left: [0, 0.5],
      right: [1, 0.5],
      center: [0.5, 0.5],
    };
    const point = (typeof anchor === "string" ? named[anchor] : anchor) as
      | number[]
      | undefined;
    if (anchor !== undefined && !(Array.isArray(point) && point.length === 2)) {
      fail(
        `${at}: anchor must be top, bottom, left, right, center or [x, y] from 0 to 1.`,
      );
    }
    return {
      x: 0,
      y: 0,
      shape: id,
      ...(point ? { anchor: { x: point[0], y: point[1] } } : {}),
    };
  }
  fail(`${at}: an end is an element id, {"id", "anchor"} or a point [x, y].`);
}

function lineData(
  state: EditState,
  spec: Record<string, unknown>,
  origin: { x: number; y: number },
  at: string,
  data: Record<string, unknown>,
) {
  if ("from" in spec) data.start = parseEnd(state, spec.from, origin, `${at} from`);
  if ("to" in spec) data.end = parseEnd(state, spec.to, origin, `${at} to`);
  if ("via" in spec) {
    const via = spec.via;
    if (
      !Array.isArray(via) ||
      !via.every(
        (point) =>
          Array.isArray(point) &&
          point.length === 2 &&
          point.every((n) => typeof n === "number"),
      )
    ) {
      fail(`${at}: via must be a list of points [[x, y], …].`);
    }
    data.via = (via as number[][]).map(([x, y]) => ({
      x: origin.x + x,
      y: origin.y + y,
    }));
  }
  for (const key of [
    "route",
    "startHead",
    "endHead",
    "stroke",
    "strokeWidth",
    "dash",
    "fontSize",
    "labelAt",
  ]) {
    if (key in spec) data[key] = spec[key];
  }
  if ("label" in spec) data.text = spec.label;
  return data;
}

function geoData(spec: Record<string, unknown>, data: Record<string, unknown>) {
  for (const key of [
    "text",
    "stroke",
    "strokeWidth",
    "dash",
    "radius",
    "fontSize",
    "textColor",
    "align",
    "valign",
    "padding",
    "blur",
  ]) {
    if (key in spec) data[key] = spec[key];
  }
  if ("gradient" in spec) {
    data.gradient = spec.gradient && {
      ...(shapeGradient(data) ?? DEFAULT_GRADIENT),
      ...(spec.gradient as Partial<ShapeGradient>),
    };
  }
  shadowData(spec, data);
  return data;
}

/** Parts left out keep their value. */
function shadowData(spec: Record<string, unknown>, data: Record<string, unknown>) {
  if (!("shadow" in spec)) return;
  data.shadow = spec.shadow && {
    ...(shapeShadow(data) ?? DEFAULT_SHADOW),
    ...(spec.shadow as Partial<ShapeShadow>),
  };
}

function imageData(spec: Record<string, unknown>, data: Record<string, unknown>) {
  for (const key of ["src", "alt"]) {
    if (typeof spec[key] === "string") data[key] = spec[key];
  }
  for (const key of ["stroke", "strokeWidth", "dash", "radius"]) {
    if (key in spec) data[key] = spec[key];
  }
  if ("shape" in spec) data.kind = spec.shape;
  if ("crop" in spec) {
    const [x, y, width, height] = spec.crop as number[];
    data.crop = { x, y, width, height };
  }
  shadowData(spec, data);
  return data;
}

function fitHeight(state: EditState, shape: StoredShape, spec: Record<string, unknown>) {
  if ("h" in spec) return;
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  const style = geoStyle(shape.data);
  const layout = geoText(
    state,
    text,
    style,
    (shape.frame.width ?? 0) - style.padding * 2,
  );
  shape.frame.height = Math.ceil(layout.height + style.padding * 2);
}

function fitWidth(state: EditState, shape: StoredShape) {
  const style = geoStyle(shape.data);
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  const natural = geoText(state, text, style, Number.POSITIVE_INFINITY);
  shape.frame.width = Math.ceil(natural.width + style.padding * 2 + 2);
}

function addElement(state: EditState, spec: Record<string, unknown>, at: string) {
  const type = spec.type;
  if (typeof type !== "string")
    fail(`${at}: add needs a type. Types: ${Object.keys(FIELDS).join(", ")}.`);
  checkFields(spec, type, at);
  const id = spec.id === undefined ? freshId(state, type) : spec.id;
  if (typeof id !== "string" || !id || id.startsWith("stroke-"))
    fail(`${at}: id must be a non-empty string.`);
  if (
    state.snapshot.shapes.some((shape) => shape.id === id) ||
    state.snapshot.strokes.some((stroke) => stroke.id === id)
  ) {
    fail(`${at}: id "${id}" already exists; use op "patch" to change it.`);
  }
  const origin = originOf(state, spec.in, at);
  const onSlide =
    typeof spec.in === "string" && stored(state, spec.in).data.slide === true;
  if (onSlide && spec.fontSize === undefined) {
    const size =
      { arrow: 24, line: 24, text: 32 }[type as "text"] ??
      (FIELDS[type]?.includes("fontSize") ? 28 : undefined);
    if (size !== undefined) spec = { ...spec, fontSize: size };
  }
  const base = (
    storedType: string,
    color: string,
    data: Record<string, unknown>,
    size: { width: number; height: number },
  ): StoredShape => {
    if (type !== "slide" && (typeof spec.x !== "number" || typeof spec.y !== "number")) {
      fail(`${at}: ${type} needs x and y.`);
    }
    return {
      id,
      type: storedType,
      frame: {
        x: origin.x + (spec.x as number),
        y: origin.y + (spec.y as number),
        width: (spec.w as number | undefined) ?? size.width,
        height: (spec.h as number | undefined) ?? size.height,
        rotation: (spec.rotation as number | undefined) ?? 0,
      },
      style: { color },
      data,
      updatedAt: state.now,
      z: state.z++,
    };
  };

  let shape: StoredShape;
  if (type === "line" || type === "arrow") {
    if (spec.from === undefined || spec.to === undefined)
      fail(`${at}: a ${type} needs from and to.`);
    const data = lineData(state, spec, origin, at, {
      route: "straight",
      startHead: "none",
      endHead: type === "arrow" ? "arrow" : "none",
      text: "",
    });
    shape = {
      id,
      type: "line",
      frame: { x: 0, y: 0, width: 1, height: 1, rotation: 0 },
      style: { color: "#334155" },
      data,
      updatedAt: state.now,
      z: state.z++,
    };
  } else if (type === "frame" || type === "slide") {
    if (type === "slide" && spec.x === undefined && spec.y === undefined) {
      const frames = state.snapshot.shapes.filter(
        (candidate) => candidate.type === "section",
      );
      const right = Math.max(
        -SLIDE.gap,
        ...frames.map((frame) => frame.frame.x + (frame.frame.width ?? 0)),
      );
      spec = {
        ...spec,
        x: right + SLIDE.gap - origin.x,
        y: (frames[0]?.frame.y ?? 0) - origin.y,
      };
    }
    shape = base(
      "section",
      (spec.fill as string | undefined) ?? "transparent",
      {
        text: spec.title ?? "",
        ...(spec.clip ? { clip: true } : {}),
        ...(typeof spec.background === "string" ? { background: spec.background } : {}),
        ...(type === "slide" ? { slide: true } : {}),
      },
      type === "slide" ? SLIDE : { width: 560, height: 340 },
    );
  } else if (type === "text") {
    const data = geoData(spec, {
      kind: "rect",
      text: "",
      strokeWidth: 0,
      align: "start",
      valign: "top",
      fontSize: TEXT_DEFAULT_SIZE,
      padding: 0,
    });
    if (spec.w === undefined) data.autoWidth = true;
    shape = base("geo", (spec.fill as string | undefined) ?? "transparent", data, {
      width: 0,
      height: 0,
    });
    if (data.autoWidth) fitWidth(state, shape);
    fitHeight(state, shape, spec);
  } else if (type === "image") {
    if (typeof spec.src !== "string") fail(`${at}: an image needs src, a URL.`);
    shape = base(
      "image",
      "transparent",
      imageData(spec, { text: "", alt: "" }),
      { width: 400, height: 300 },
    );
  } else if (type === "model") {
    if (typeof spec.src !== "string") fail(`${at}: a model needs src, a URL.`);
    shape = base(
      "model",
      "transparent",
      {
        text: "",
        src: spec.src,
        ...(typeof spec.filename === "string" ? { filename: spec.filename } : {}),
        ...(typeof spec.yaw === "number" ? { yaw: spec.yaw } : {}),
        ...(typeof spec.pitch === "number" ? { pitch: spec.pitch } : {}),
      },
      { width: 360, height: 300 },
    );
  } else if (type === "page") {
    if ((typeof spec.documentId === "string") === (typeof spec.src === "string")) {
      fail(
        `${at}: a page needs either documentId, a repository, or src, an uploaded .html file.`,
      );
    }
    const title = typeof spec.title === "string" ? { title: spec.title } : {};
    shape = base(
      "page",
      "transparent",
      typeof spec.src === "string"
        ? { src: spec.src, ...title }
        : {
            documentId: spec.documentId,
            path: spec.path ?? "index.html",
            commit: spec.commit ?? null,
            ...title,
          },
      { width: 1280, height: 840 },
    );
  } else {
    const kind = (type === "circle" ? "ellipse" : type) as GeoKind;
    const data = geoData(spec, { kind, text: "" });
    const style = geoStyle(data);
    let size = String(data.text).trim()
      ? sizeForText(
          {
            kind,
            text: String(data.text),
            fontSize: style.fontSize,
            padding: style.padding,
            w: spec.w as number | undefined,
            h: spec.h as number | undefined,
          },
          state.faces,
        )
      : kind === "rect"
        ? { width: 200, height: 100 }
        : { width: 140, height: 140 };
    if (kind === "path") {
      const points = spec.points;
      if (
        !Array.isArray(points) ||
        points.length < 2 ||
        !points.every((point) => Array.isArray(point) && point.length === 2)
      ) {
        fail(`${at}: a path needs points, [[x, y], …] relative to its x, y.`);
      }
      const xs = (points as number[][]).map((point) => point[0]);
      const ys = (points as number[][]).map((point) => point[1]);
      const x0 = Math.min(...xs);
      const y0 = Math.min(...ys);
      size = {
        width: Math.max(1, Math.max(...xs) - x0),
        height: Math.max(1, Math.max(...ys) - y0),
      };
      data.points = (points as number[][]).map(([x, y]) => ({
        x: (x - x0) / size.width,
        y: (y - y0) / size.height,
      }));
      data.closed = spec.closed !== false;
      spec = {
        ...spec,
        x: (spec.x as number) + x0,
        y: (spec.y as number) + y0,
        w: size.width,
        h: size.height,
      };
    }
    shape = base("geo", (spec.fill as string | undefined) ?? "#ffffff", data, size);
  }
  state.snapshot.shapes.push(shape);
  if (typeof spec.in === "string") state.placed.set(id, spec.in);
  state.touched.add(id);
  state.created.push(id);
  if (type === "slide" && typeof spec.title === "string" && spec.title) {
    addElement(
      state,
      {
        type: "text",
        id: `${id}-title`,
        in: id,
        ...SLIDE_TITLE,
        text: `**${spec.title}**`,
      },
      `${at} (title)`,
    );
  }
}

function updateElement(state: EditState, rawSpec: Record<string, unknown>, at: string) {
  if (typeof rawSpec.id !== "string") fail(`${at}: update needs the id of an element.`);
  const id = rawSpec.id;
  const ink = storedInk(state, id);
  if (ink) {
    updateInk(state, rawSpec, ink, at);
    return;
  }
  const shape = stored(state, id);
  const current = scene(state).byId.get(id);
  if (!current) fail(`${at}: "${id}" cannot be read.`);

  const entry: Record<string, unknown> = { ...rawSpec };
  delete entry.id;
  delete entry.op;
  if (entry.kind === "shape" || entry.kind === "stroke") delete entry.kind;
  delete entry.group;
  const rawFrame = entry.frame;
  const rawStyle = entry.style;
  const rawData = entry.data;
  delete entry.frame;
  delete entry.style;
  delete entry.data;
  const rawZ = entry.z;
  const rawLocked = entry.locked;
  delete entry.z;
  delete entry.locked;

  const currentType = agentType(current);
  const requestedType =
    typeof entry.type === "string" && entry.type !== currentType ? entry.type : undefined;
  if (requestedType !== undefined) {
    if (shape.type === "line") {
      if (requestedType !== "arrow" && requestedType !== "line") {
        fail(
          `${at}: a ${currentType} cannot become a ${requestedType}; delete it and add a new one.`,
        );
      }
      if (entry.startHead === undefined && entry.endHead === undefined) {
        const style = lineStyle(shape.data);
        if (requestedType === "arrow" && style.end === "none") entry.endHead = "arrow";
        if (requestedType === "line") {
          entry.startHead = "none";
          entry.endHead = "none";
        }
      }
    } else {
      const geo = new Set<string>([...GEO_KINDS, "circle", "text"]);
      const isGeoShape = shape.type === "geo" || shape.type === "text";
      if (!(isGeoShape && geo.has(currentType) && geo.has(requestedType))) {
        fail(
          `${at}: a ${currentType} cannot become a ${requestedType}; delete it and add a new one.`,
        );
      }
    }
  }
  const fieldType = typeof entry.type === "string" ? entry.type : currentType;
  checkFields({ id, ...entry }, fieldType, at);
  const origin = updateOrigin(state, id, entry, at);
  if (entry.in === null) state.placed.delete(id);
  else if (typeof entry.in === "string") state.placed.set(id, entry.in);

  if (shape.type === "line") {
    lineData(state, entry, origin, at, shape.data);
    if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
      shape.data = mergeFields(
        shape.data,
        rawData as Record<string, unknown>,
        at,
        "data",
      );
    }
    if (rawStyle && typeof rawStyle === "object" && !Array.isArray(rawStyle)) {
      shape.style = mergeFields(
        shape.style,
        rawStyle as Record<string, unknown>,
        at,
        "style",
      ) as StoredShape["style"];
    }
  } else {
    const oldX = shape.frame.x;
    const oldY = shape.frame.y;
    const baseX = typeof entry.x === "number" ? origin.x + entry.x : oldX;
    const baseY = typeof entry.y === "number" ? origin.y + entry.y : oldY;
    const wasText = currentType === "text";
    if (entry.type === "text" && !wasText) {
      shape.data.kind = "rect";
      shape.style.color = "transparent";
      shape.data.gradient = null;
      if (!("strokeWidth" in entry)) shape.data.strokeWidth = 0;
      if (!("padding" in entry)) shape.data.padding = 0;
      if (!("align" in entry)) shape.data.align = "start";
      if (!("valign" in entry)) shape.data.valign = "top";
    } else if (
      typeof requestedType === "string" &&
      (shape.type === "geo" || shape.type === "text")
    ) {
      shape.data.kind = requestedType === "circle" ? "ellipse" : requestedType;
    }
    if (typeof entry.x === "number") shape.frame.x = origin.x + entry.x;
    if (typeof entry.y === "number") shape.frame.y = origin.y + entry.y;
    if ("in" in entry && typeof entry.x !== "number" && typeof entry.y !== "number")
      fail(`${at}: moving into a frame needs x and y within it.`);
    if (typeof entry.w === "number") shape.frame.width = entry.w;
    if (typeof entry.h === "number") shape.frame.height = entry.h;
    if (typeof entry.rotation === "number") shape.frame.rotation = entry.rotation;
    if (typeof entry.fill === "string") shape.style.color = entry.fill;

    if (shape.type === "section") {
      if ("title" in entry) {
        shape.data.text = entry.title;
        const title = state.snapshot.shapes.find(
          (candidate) => candidate.id === `${id}-title`,
        );
        if (shape.data.slide === true && title) {
          title.data.text = `**${String(entry.title)}**`;
          fitHeight(state, title, {});
          title.updatedAt = state.now;
          state.touched.add(title.id);
        }
      }
      if ("clip" in entry) shape.data.clip = entry.clip === true;
      if (typeof entry.background === "string") shape.data.background = entry.background;
    } else if (shape.type === "geo") {
      const isPath =
        entry.type === "path" ||
        shape.data.kind === "path" ||
        (Array.isArray(entry.points) && geoStyle(shape.data).kind === "path");
      if (isPath && Array.isArray(entry.points)) {
        const points = entry.points;
        if (
          points.length < 2 ||
          !points.every(
            (point) =>
              Array.isArray(point) &&
              point.length === 2 &&
              point.every((value) => typeof value === "number"),
          )
        ) {
          fail(`${at}: a path needs points, [[x, y], …] relative to its x, y.`);
        }
        const xs = (points as number[][]).map((point) => point[0]);
        const ys = (points as number[][]).map((point) => point[1]);
        const x0 = Math.min(...xs);
        const y0 = Math.min(...ys);
        const width = Math.max(1, Math.max(...xs) - x0);
        const height = Math.max(1, Math.max(...ys) - y0);
        shape.frame.x = baseX + x0;
        shape.frame.y = baseY + y0;
        shape.frame.width = width;
        shape.frame.height = height;
        shape.data.points = (points as number[][]).map(([x, y]) => ({
          x: (x - x0) / width,
          y: (y - y0) / height,
        }));
      }
      geoData(entry, shape.data);
      if (isPath && "closed" in entry) shape.data.closed = entry.closed !== false;
      if (isPath) delete shape.data.autoWidth;
      const style = geoStyle(shape.data);
      const isText =
        style.kind === "rect" &&
        shape.style.color === "transparent" &&
        !shape.data.gradient &&
        style.strokeWidth === 0;
      if (isText) {
        if ("w" in entry) delete shape.data.autoWidth;
        else if (
          shape.data.autoWidth &&
          ("text" in entry || "fontSize" in entry || "padding" in entry)
        )
          fitWidth(state, shape);
        if (!("h" in entry)) fitHeight(state, shape, entry);
      } else if (
        !("h" in entry) &&
        ["text", "fontSize", "padding", "type", "w"].some((key) => key in entry)
      ) {
        if (style.kind !== "path" && String(shape.data.text ?? "").trim()) {
          const fitted = sizeForText(
            {
              kind: style.kind,
              text: String(shape.data.text),
              fontSize: style.fontSize,
              padding: style.padding,
              w: shape.frame.width,
            },
            state.faces,
          );
          shape.frame.height = Math.max(shape.frame.height ?? 0, fitted.height);
        }
      }
    } else if (shape.type === "text") {
      if ("text" in entry) shape.data.text = entry.text;
      if (typeof entry.fontSize === "number") shape.data.fontScale = entry.fontSize / 15;
    } else if ("text" in entry) {
      shape.data.text = entry.text;
    }
    if (shape.type === "image") {
      imageData(entry, shape.data);
    }
    if (shape.type === "page") {
      for (const key of ["documentId", "commit", "path", "src", "title"]) {
        if (key in entry) shape.data[key] = entry[key];
      }
    }
    if (shape.type === "model") {
      if (typeof entry.src === "string") shape.data.src = entry.src;
      if (typeof entry.filename === "string") shape.data.filename = entry.filename;
      if (typeof entry.yaw === "number") shape.data.yaw = entry.yaw;
      if (typeof entry.pitch === "number") shape.data.pitch = entry.pitch;
    }
    if (rawFrame && typeof rawFrame === "object" && !Array.isArray(rawFrame)) {
      shape.frame = mergeFields(
        shape.frame,
        rawFrame as Record<string, unknown>,
        at,
        "frame",
      ) as StoredShape["frame"];
    }
    if (rawStyle && typeof rawStyle === "object" && !Array.isArray(rawStyle)) {
      shape.style = mergeFields(
        shape.style,
        rawStyle as Record<string, unknown>,
        at,
        "style",
      ) as StoredShape["style"];
    }
    if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
      shape.data = mergeFields(
        shape.data,
        rawData as Record<string, unknown>,
        at,
        "data",
      );
    }
  }
  if (rawZ !== undefined) {
    if (typeof rawZ !== "number") fail(`${at}: z must be a number.`);
    shape.z = rawZ;
  }
  if (rawLocked !== undefined) {
    if (typeof rawLocked !== "boolean") fail(`${at}: locked must be true or false.`);
    shape.locked = rawLocked;
  }
  shape.updatedAt = state.now;
  state.touched.add(id);
}

const COLOR_FIELDS = new Set(["color", "fill", "stroke", "textColor", "background"]);

function mergeFields(
  current: unknown,
  patch: Record<string, unknown>,
  at: string,
  path: string,
): Record<string, unknown> {
  const target =
    current && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch)) {
    const field = path ? `${path}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      target[key] = mergeFields(target[key], value as Record<string, unknown>, at, field);
      continue;
    }
    if (COLOR_FIELDS.has(key) && typeof value === "string") {
      try {
        parseColor(value);
      } catch {
        fail(`${at}: ${field} "${value}" is not a colour; use #rrggbb or rgba().`);
      }
    }
    target[key] = value;
  }
  return target;
}

function patchElements(state: EditState, spec: Record<string, unknown>, at: string) {
  const ids = Array.isArray(spec.ids)
    ? spec.ids
    : typeof spec.id === "string"
      ? [spec.id]
      : [];
  if (ids.length === 0) fail(`${at}: patch needs id or ids.`);
  if (ids.some((id) => typeof id !== "string"))
    fail(`${at}: ids must be a list of element ids.`);
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === "op" || key === "id" || key === "ids" || key === "props") continue;
    fields[key] = value;
  }
  if (spec.props !== undefined) {
    if (!spec.props || typeof spec.props !== "object" || Array.isArray(spec.props))
      fail(`${at}: props must be an object of element fields.`);
    Object.assign(fields, spec.props as Record<string, unknown>);
  }
  if (Object.keys(fields).length === 0)
    fail(`${at}: patch needs at least one field to change.`);
  for (const rawId of ids as string[]) {
    const id = rawId;
    const ink = storedInk(state, id);
    if (ink) {
      updateInk(state, { ...fields, id }, ink, `${at} (${id})`);
      continue;
    }
    const exists = state.snapshot.shapes.some((shape) => shape.id === id);
    if (!exists) {
      const group = state.snapshot.shapes.some((shape) => shape.data.group === id);
      if (group)
        fail(
          `${at}: "${id}" is a group (diagram/chart); patch its element ids or replace it with the same operation and id.`,
        );
      fail(`${at}: No element "${id}". Read the canvas for the current ids.`);
    }
    updateElement(state, { ...fields, id }, `${at} (${id})`);
  }
}

function addInk(state: EditState, spec: Record<string, unknown>, at: string) {
  const points = parseInkPoints(spec.points, at);
  const id = spec.id === undefined ? freshId(state, "ink") : spec.id;
  if (typeof id !== "string" || !id) fail(`${at}: id must be a non-empty string.`);
  if (id.startsWith("stroke-")) fail(`${at}: id must not start with "stroke-".`);
  if (
    state.snapshot.shapes.some((shape) => shape.id === id) ||
    state.snapshot.strokes.some((stroke) => stroke.id === id)
  )
    fail(`${at}: id "${id}" already exists.`);
  const style: Record<string, unknown> = {
    ...FREEHAND_STYLE,
  };
  if (spec.style && typeof spec.style === "object" && !Array.isArray(spec.style)) {
    for (const [key, value] of Object.entries(spec.style as Record<string, unknown>)) {
      setInkStyle(style, key, value, at);
    }
  }
  for (const key of ["stroke", "fill", "color", "strokeWidth", "width", "opacity"]) {
    if (key in spec) setInkStyle(style, key, spec[key], at);
  }
  for (const key of Object.keys(spec)) {
    if (
      ![
        "op",
        "id",
        "type",
        "kind",
        "in",
        "points",
        "style",
        "stroke",
        "fill",
        "color",
        "strokeWidth",
        "width",
        "opacity",
        "rotation",
        "locked",
      ].includes(key)
    ) {
      fail(`${at}: ink has no field "${key}".`);
    }
  }
  const stroke: Record<string, unknown> = {
    id,
    points,
    style,
    updatedAt: state.now,
    z: state.now,
  };
  if ("rotation" in spec) {
    if (typeof spec.rotation !== "number") fail(`${at}: rotation must be a number.`);
    stroke.rotation = spec.rotation;
  }
  state.snapshot.strokes.push(stroke);
  state.created.push(id);
  state.touched.add(id);
}

function deleteElements(state: EditState, ids: unknown, at: string) {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
    fail(`${at}: delete needs ids, a list of element ids.`);
  const { byId } = scene(state);
  const gone = new Set<string>();
  const goneInk = new Set<string>();
  for (const id of ids) {
    if (storedInk(state, id)) {
      goneInk.add(id);
      continue;
    }
    const parts = state.snapshot.shapes.filter((shape) => shape.data.group === id);
    if (parts.length > 0) for (const part of parts) gone.add(part.id);
    else gone.add(stored(state, id).id);
  }
  for (const shape of state.snapshot.shapes) {
    if (shape.type !== "line" || gone.has(shape.id)) continue;
    const resolved = resolveLine(shape.data, (id) => byId.get(id), 0.5);
    let detached = false;
    for (const [key, at] of [
      ["start", resolved.points[0]],
      ["end", resolved.points[resolved.points.length - 1]],
    ] as const) {
      const end = lineEnd(shape.data[key]);
      if (end.shape && gone.has(end.shape)) {
        shape.data[key] = { x: at.x, y: at.y };
        detached = true;
      }
    }
    if (detached) {
      shape.updatedAt = state.now;
      state.touched.add(shape.id);
    }
  }
  state.snapshot.shapes = state.snapshot.shapes.filter((shape) => !gone.has(shape.id));
  if (goneInk.size > 0) {
    state.snapshot.strokes = state.snapshot.strokes.filter(
      (stroke) => !goneInk.has(String(stroke.id)),
    );
  }
}

function reorder(state: EditState, ids: unknown, front: boolean, at: string) {
  if (!Array.isArray(ids)) fail(`${at}: needs ids.`);
  const zs = state.snapshot.shapes.map((shape) => shape.z ?? shape.updatedAt);
  let z = front ? Math.max(state.z, ...zs) + 1 : Math.min(...zs) - ids.length;
  for (const id of ids) {
    const shape = state.snapshot.shapes.find((candidate) => candidate.id === id);
    if (shape) shape.z = z++;
  }
  state.z = Math.max(state.z, z);
}

function alignElements(state: EditState, spec: Record<string, unknown>, at: string) {
  const edges = ["left", "center", "right", "top", "middle", "bottom"];
  if (!Array.isArray(spec.ids) || spec.ids.length < 2)
    fail(`${at}: align needs ids, two or more.`);
  if (!edges.includes(spec.edge as string))
    fail(`${at}: edge must be one of ${edges.join(", ")}.`);
  const shapes = (spec.ids as unknown[])
    .map(String)
    .filter((id) => state.snapshot.shapes.some((shape) => shape.id === id))
    .map((id) => stored(state, id));
  if (shapes.length < 2) fail(`${at}: align needs two or more shapes.`);
  if (shapes.some((shape) => shape.type === "line"))
    fail(`${at}: lines follow what they join; align the shapes instead.`);
  const horizontal = ["left", "center", "right"].includes(spec.edge as string);
  const start = (shape: StoredShape) => (horizontal ? shape.frame.x : shape.frame.y);
  const size = (shape: StoredShape) =>
    horizontal ? (shape.frame.width ?? 0) : (shape.frame.height ?? 0);
  const low = Math.min(...shapes.map(start));
  const high = Math.max(...shapes.map((shape) => start(shape) + size(shape)));
  for (const shape of shapes) {
    const value =
      spec.edge === "left" || spec.edge === "top"
        ? low
        : spec.edge === "right" || spec.edge === "bottom"
          ? high - size(shape)
          : (low + high) / 2 - size(shape) / 2;
    if (horizontal) shape.frame.x = value;
    else shape.frame.y = value;
    shape.updatedAt = state.now;
    state.touched.add(shape.id);
  }
}

function distributeElements(state: EditState, spec: Record<string, unknown>, at: string) {
  if (!Array.isArray(spec.ids) || spec.ids.length < 3)
    fail(`${at}: distribute needs ids, three or more.`);
  if (spec.axis !== "x" && spec.axis !== "y") fail(`${at}: axis must be x or y.`);
  if (spec.gap !== undefined && typeof spec.gap !== "number")
    fail(`${at}: gap must be a number.`);
  const axis = spec.axis;
  const size = (shape: StoredShape) =>
    axis === "x" ? (shape.frame.width ?? 0) : (shape.frame.height ?? 0);
  const shapes = (spec.ids as unknown[])
    .map(String)
    .filter((id) => state.snapshot.shapes.some((shape) => shape.id === id))
    .map((id) => stored(state, id))
    .sort((a, b) => a.frame[axis] - b.frame[axis]);
  if (shapes.length < 3) fail(`${at}: distribute needs three or more shapes.`);
  const first = shapes[0];
  const last = shapes[shapes.length - 1];
  const total = shapes.reduce((sum, shape) => sum + size(shape), 0);
  const gap =
    typeof spec.gap === "number"
      ? spec.gap
      : (last.frame[axis] + size(last) - first.frame[axis] - total) / (shapes.length - 1);
  let cursor = first.frame[axis];
  for (const shape of shapes) {
    shape.frame[axis] = cursor;
    cursor += size(shape) + gap;
    shape.updatedAt = state.now;
    state.touched.add(shape.id);
  }
}

interface CanvasEditResult {
  created: string[];
  warnings: string[];
  placed?: Record<string, { x: number; y: number; w: number; h: number }>;
  frames: Record<string, { x: number; y: number; w: number; h: number }>;
  bounds?: { x: number; y: number; w: number; h: number };
}

export function applyCanvasOperations(
  snapshot: StoredSnapshot,
  operations: unknown,
  faces: ReadonlyMap<FontFace, Font>,
): { snapshot: StoredSnapshot; result: CanvasEditResult } {
  if (!Array.isArray(operations) || operations.length === 0)
    fail("operations must be a non-empty list.");
  const now = Date.now();
  const copy = structuredClone(snapshot);
  const state: EditState = {
    snapshot: copy,
    faces,
    now,
    z: Math.max(now, ...copy.shapes.map((shape) => (shape.z ?? shape.updatedAt) + 1)),
    touched: new Set(),
    created: [],
    placed: new Map(),
  };
  const placed: NonNullable<CanvasEditResult["placed"]> = {};
  operations.forEach((raw, index) => {
    const at = `operation ${index + 1}`;
    if (!raw || typeof raw !== "object") fail(`${at}: must be an object with "op".`);
    const { op: written, ...given } = raw as Record<string, unknown>;
    const generated =
      written === "add" && (given.type === "chart" || given.type === "diagram");
    const op = generated ? given.type : written;
    const { type: _type, ...rest } = given;
    const spec = generated ? rest : given;
    if (op === "add" && (spec.type === "ink" || spec.kind === "stroke"))
      addInk(state, spec, at);
    else if (op === "add") addElement(state, spec, at);
    else if (op === "patch" || op === "update") patchElements(state, spec, at);
    else if (op === "align") alignElements(state, spec, at);
    else if (op === "distribute") distributeElements(state, spec, at);
    else if (op === "delete") deleteElements(state, spec.ids, at);
    else if (op === "front" || op === "back")
      reorder(state, spec.ids, op === "front", at);
    else if (op === "diagram" || op === "chart") {
      const context = {
        faces,
        at,
        fail,
        exists: (id: string) => state.snapshot.shapes.some((shape) => shape.id === id),
        frameSize: (id: string) => {
          originOf(state, id, at);
          const frame = stored(state, id).frame;
          return { width: frame.width ?? 0, height: frame.height ?? 0 };
        },
      };
      if (spec.id !== undefined && typeof spec.id !== "string")
        fail(`${at}: id must be a string.`);
      const group = (spec.id as string | undefined) ?? freshGroup(state, op);
      const previous = state.snapshot.shapes
        .filter((shape) => shape.data.group === group)
        .map((shape) => shape.id);
      if (previous.length > 0) deleteElements(state, previous, at);
      const before = state.created.length;
      const onSlide =
        typeof spec.in === "string" && stored(state, spec.in).data.slide === true;
      if (op === "diagram") {
        const { id: _id, ...given } = spec;
        const style = (given.style ?? {}) as Record<string, unknown>;
        const diagram =
          onSlide && style.fontSize === undefined
            ? { ...given, style: { ...style, fontSize: 28 } }
            : given;
        const laid = layoutDiagram(diagram, context);
        for (const element of laid.elements)
          addElement(state, element, `${at} (${String(element.id ?? element.type)})`);
        separateLabels(state, state.created.slice(before));
        placed[group] = laid.bounds;
      } else {
        const laid = layoutChart(
          { ...(onSlide ? { fontSize: 26 } : {}), ...spec, id: group },
          context,
        );
        for (const element of laid.elements)
          addElement(state, element, `${at} (${String(element.id)})`);
        placed[group] = laid.bounds;
      }
      for (const id of state.created.slice(before)) stored(state, id).data.group = group;
      if (op === "chart")
        state.created.splice(
          before,
          Infinity,
          `${group}-* (${state.created.length - before} elements)`,
        );
    } else
      fail(
        `${at}: op must be add, patch, update, delete, front, back, align, distribute, diagram or chart.`,
      );
  });
  return {
    snapshot: copy,
    result: {
      created: state.created,
      ...checkLayout(state),
      ...(Object.keys(placed).length ? { placed } : {}),
    },
  };
}

function isStroke(shape: SceneShape) {
  return (
    shape.type === "line" ||
    (shape.type === "geo" &&
      geoStyle(shape.data).kind === "path" &&
      shape.data.closed === false)
  );
}

function labelRect(
  state: EditState,
  shape: SceneShape,
  lookup: (id: string) => SceneShape | undefined,
  t: number,
) {
  const label = typeof shape.data.text === "string" ? shape.data.text : "";
  if (!label) return null;
  const layout = measureText(state, label, lineStyle(shape.data).fontSize, 240);
  const at = lineLabelCenter(resolveLine(shape.data, lookup, 0.5).points, t, layout);
  return {
    x: at.x - layout.width / 2 - 4,
    y: at.y - layout.height / 2 - 2,
    width: layout.width + 8,
    height: layout.height + 4,
  };
}

function separateLabels(state: EditState, ids: readonly string[]) {
  const { shapes, byId } = scene(state);
  const lookup = (id: string) => byId.get(id);
  const created = new Set(ids);
  const taken: Rect[] = shapes
    .filter((shape) => created.has(shape.id) && shape.type !== "line")
    .map((shape) => shapeBounds(shape, lookup));
  for (const shape of shapes) {
    if (!created.has(shape.id) || shape.type !== "line" || !shape.data.text) continue;
    const spot = [0.5, 0.35, 0.65, 0.25, 0.75, 0.15, 0.85]
      .map((t) => ({ t, rect: labelRect(state, shape, lookup, t) }))
      .find(({ rect }) => rect && !taken.some((other) => overlap(rect, other)));
    if (!spot?.rect) continue;
    taken.push(spot.rect);
    if (spot.t !== 0.5) stored(state, shape.id).data.labelAt = spot.t;
  }
}

function inkBounds(state: EditState, shape: SceneShape, bounds: Rect): Rect {
  if (shape.type !== "geo" || agentType(shape) !== "text") return bounds;
  const style = geoStyle(shape.data);
  const box = geoLabelBox(style, shape.frame);
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  const layout = geoText(state, text, style, box.width);
  const slack = Math.max(0, box.width - layout.width);
  const x =
    box.x + (style.align === "center" ? slack / 2 : style.align === "end" ? slack : 0);
  return {
    x: shape.frame.x + x,
    y: shape.frame.y + box.y,
    width: layout.width,
    height: Math.min(box.height, layout.height),
  };
}

function checkLayout(state: EditState) {
  const { shapes, byId } = scene(state);
  const lookup = (id: string) => byId.get(id);
  const parents = parentFrames(shapes);
  const warnings: string[] = [];
  const frames: CanvasEditResult["frames"] = {};
  const touched = shapes.filter((shape) => state.touched.has(shape.id));
  const ink = new Map(
    shapes.map((shape) => [
      shape.id,
      inkBounds(state, shape, shapeBounds(shape, lookup)),
    ]),
  );
  const touchedRects: Rect[] = [];
  for (const shape of touched) {
    const bounds = shapeBounds(shape, lookup);
    touchedRects.push(ink.get(shape.id) ?? bounds);
    const parent = byId.get(parents.get(shape.id) ?? "");
    if (parent) frames[parent.id] = roundRect(parent.frame);
    if (shape.type === "section") frames[shape.id] = roundRect(shape.frame);
    if (
      shape.type === "geo" &&
      typeof shape.data.text === "string" &&
      shape.data.text.trim()
    ) {
      const style = geoStyle(shape.data);
      const box = geoLabelBox(style, shape.frame);
      const layout = geoText(state, shape.data.text, style, box.width);
      if (layout.height > box.height + 1) {
        const extra = Math.ceil(layout.height - box.height);
        warnings.push(
          `${shape.id}: text needs ${extra}px more height than the ${style.kind === "rect" ? "box" : style.kind} gives it; raise h by ${extra} or lower fontSize.`,
        );
      }
      if (layout.width > box.width + 1)
        warnings.push(
          `${shape.id}: a word is wider than the box; raise w or lower fontSize.`,
        );
    }
    if (shape.type === "line") {
      const { points } = resolveLine(shape.data, lookup, 0.5);
      const length = points
        .slice(1)
        .reduce(
          (sum, point, i) =>
            sum + Math.hypot(point.x - points[i].x, point.y - points[i].y),
          0,
        );
      if (length < 12)
        warnings.push(
          `${shape.id}: the line is ${Math.round(length)}px long, so its ends overlap; move what it joins apart.`,
        );
      const mine = labelRect(state, shape, lookup, lineStyle(shape.data).labelAt);
      const covered =
        mine &&
        shapes.find(
          (other) =>
            !isStroke(other) &&
            other.type !== "section" &&
            overlap(mine, inkBounds(state, other, shapeBounds(other, lookup))),
        );
      if (covered) {
        warnings.push(
          `${shape.id}'s label overlaps ${covered.id}; move the shapes apart, shorten the label or set labelAt.`,
        );
      }
      for (const other of shapes) {
        if (
          other.id === shape.id ||
          other.type !== "line" ||
          (state.touched.has(other.id) && other.id < shape.id)
        )
          continue;
        const theirs = labelRect(state, other, lookup, lineStyle(other.data).labelAt);
        if (mine && theirs && overlap(mine, theirs))
          warnings.push(
            `${shape.id}'s label overlaps ${other.id}'s; set labelAt (0–1 along the line) on one of them.`,
          );
      }
      continue;
    }
    const intended = byId.get(state.placed.get(shape.id) ?? "");
    const host =
      intended ??
      shapes.find(
        (frame) =>
          frame.type === "section" &&
          frame.id !== shape.id &&
          (overlap(frame.frame, bounds)?.width ?? 0) *
            (overlap(frame.frame, bounds)?.height ?? 0) >
            (bounds.width * bounds.height) / 2,
      );
    if (host && !contains(host.frame, bounds)) {
      const local = { x: bounds.x - host.frame.x, y: bounds.y - host.frame.y };
      warnings.push(
        `${shape.id}: reaches x ${Math.round(local.x)}…${Math.round(local.x + bounds.width)}, y ${Math.round(local.y)}…${Math.round(local.y + bounds.height)} in ${host.id}, outside its ${Math.round(host.frame.width)}×${Math.round(host.frame.height)}.`,
      );
    }
    const mine = ink.get(shape.id) ?? bounds;
    if (isStroke(shape)) continue;
    for (const other of shapes) {
      if (
        other.id === shape.id ||
        isStroke(other) ||
        other.type === "section" ||
        shape.type === "section"
      )
        continue;
      if (parents.get(other.id) !== parents.get(shape.id)) continue;
      if (typeof shape.data.group === "string" && shape.data.group === other.data.group)
        continue;
      if (state.touched.has(other.id) && other.id < shape.id) continue;
      const theirs = ink.get(other.id) ?? shapeBounds(other, lookup);
      const hit = overlap(mine, theirs);
      if (!hit || hit.width < 4 || hit.height < 4) continue;
      if (
        contains(shapeBounds(shape, lookup), theirs) ||
        contains(shapeBounds(other, lookup), mine)
      )
        continue;
      warnings.push(
        `${shape.id} overlaps ${other.id} by ${Math.round(hit.width)}×${Math.round(hit.height)}px.`,
      );
    }
  }
  return {
    warnings,
    frames,
    ...(touchedRects.length > 0 ? { bounds: roundRect(union(touchedRects)) } : {}),
  };
}

export { CanvasEditError };
