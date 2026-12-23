import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import type { CanvasFrame } from "#canvas-lib/runtime/extensionApi.ts";
import { parseColor, type Rgba } from "./webgl.ts";

/** What a shape's fill colour turns into across the shape. */
export interface ShapeGradient {
  type: "linear" | "radial";
  color: string;
  /** Direction of a linear one in degrees, as in CSS: 0 points up, 90 right. */
  angle: number;
}

export const DEFAULT_GRADIENT: ShapeGradient = {
  type: "linear",
  color: "#2563eb",
  angle: 180,
};

/** Lightness, a, b and opacity. */
type Oklab = readonly [number, number, number, number];

/** Blends in OKLab, which keeps the steps between two colours even. */
export interface GradientPaint {
  from: Oklab;
  to: Oklab;
  radial: boolean;
  /** Relative to the frame's position. */
  center: CanvasPoint;
  /** Maps an offset from the centre to gradient space, row by row. */
  matrix: readonly [number, number, number, number];
}

export type FillPaint = Rgba | GradientPaint;

interface FilledShape {
  frame: CanvasFrame;
  style: { color: string };
  data: Record<string, unknown>;
}

function toOklab([red, green, blue, alpha]: Rgba): Oklab {
  const linear = (value: number) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  const r = linear(red);
  const g = linear(green);
  const b = linear(blue);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    alpha,
  ];
}

/** Matches `oklabToSrgb` in the gradient shader. */
function fromOklab([lightness, a, b, alpha]: Oklab): Rgba {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const encoded = (value: number) => {
    const inside = Math.min(1, Math.max(0, value));
    return inside <= 0.0031308 ? inside * 12.92 : 1.055 * inside ** (1 / 2.4) - 0.055;
  };
  return [
    encoded(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encoded(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encoded(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    alpha,
  ];
}

export const isGradient = (paint: FillPaint): paint is GradientPaint => "from" in paint;

export function shapeGradient(data: Record<string, unknown>): ShapeGradient | null {
  if (!data.gradient) return null;
  const { type, color, angle } = data.gradient as ShapeGradient;
  const valid =
    (type === "linear" || type === "radial") &&
    typeof color === "string" &&
    Number.isFinite(angle);
  if (!valid) throw new Error(`Invalid gradient ${JSON.stringify(data.gradient)}`);
  return { type, color, angle };
}

export function shapeFill({ frame, style, data }: FilledShape): FillPaint {
  const from = parseColor(style.color);
  const gradient = shapeGradient(data);
  if (!gradient) return from;
  const { width, height } = frame;
  const turn = (frame.rotation * Math.PI) / 180;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const radial = gradient.type === "radial";
  const angle = (gradient.angle * Math.PI) / 180;
  const x = Math.sin(angle);
  const y = -Math.cos(angle);
  const length = Math.abs(width * x) + Math.abs(height * y);
  return {
    from: toOklab(from),
    to: toOklab(parseColor(gradient.color)),
    radial,
    center: { x: width / 2, y: height / 2 },
    matrix: radial
      ? [cos / (width / 2), sin / (width / 2), -sin / (height / 2), cos / (height / 2)]
      : [(cos * x - sin * y) / length, (sin * x + cos * y) / length, 0, 0],
  };
}

/** The least and the most opaque the fill gets. */
export function fillOpacity(paint: FillPaint): { min: number; max: number } {
  if (!isGradient(paint)) return { min: paint[3], max: paint[3] };
  return {
    min: Math.min(paint.from[3], paint.to[3]),
    max: Math.max(paint.from[3], paint.to[3]),
  };
}

function mixed(from: Oklab, to: Oklab, t: number): Rgba {
  const alpha = from[3] * (1 - t) + to[3] * t;
  if (alpha === 0) return [0, 0, 0, 0];
  const channel = (i: 0 | 1 | 2) =>
    (from[i] * from[3] * (1 - t) + to[i] * to[3] * t) / alpha;
  return fromOklab([channel(0), channel(1), channel(2), alpha]);
}

/** The colour at a point relative to the frame's position. */
export function gradientColorAt(paint: GradientPaint, x: number, y: number): Rgba {
  const { center, matrix, radial } = paint;
  const dx = x - center.x;
  const dy = y - center.y;
  const u = matrix[0] * dx + matrix[1] * dy;
  const v = matrix[2] * dx + matrix[3] * dy;
  const t = radial ? Math.hypot(u, v) : u + 0.5;
  return mixed(paint.from, paint.to, Math.min(1, Math.max(0, t)));
}

/** One colour that stands for the whole fill, such as to pick a readable text colour. */
export function averageFill({ style, data }: Omit<FilledShape, "frame">): string {
  const gradient = shapeGradient(data);
  if (!gradient) return style.color;
  const color = mixed(
    toOklab(parseColor(style.color)),
    toOklab(parseColor(gradient.color)),
    0.5,
  );
  const hex = color.map((value) => Math.round(value * 255).toString(16).padStart(2, "0"));
  return `#${hex.join("")}`;
}
